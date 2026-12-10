//! WebSocket endpoint: the handshake here, then one task per connection.
//!
//! - `run`: the connection's loop, its dispatch of client messages, its end.
//! - `rooms`: joining, leaving and following items, and the events GLPI publishes.
//! - `edit`: locks, `compose` and shared drafts, in a joined room.
//! - `outbox`: the queue the writer task drains to the socket.

mod edit;
mod outbox;
mod rooms;
mod run;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::WebSocketUpgrade;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use governor::DefaultDirectRateLimiter;
use tokio::sync::mpsc;
use tokio::time::Instant;
use tracing::{info, warn};

use crate::auth;
use crate::events::Delivery;
use crate::locks::{self, Holder};
use crate::presence::Entry;
use crate::protocol::{ErrorCode, Room, ServerMsg, WorldUser};
use crate::registry::{RegisterError, Registration};
use crate::server::AppState;
use crate::store::{Grant, Session};
use outbox::{Flow, Outbox};

/// Minimum interval between broadcast `world_move` updates per connection (max 20 Hz).
pub(super) const WORLD_MOVE_MIN_INTERVAL: Duration = Duration::from_millis(50);
/// `world_game` events a connection may broadcast at once (token bucket size).
pub(super) const WORLD_GAME_BURST: u32 = 3;
/// One `world_game` token comes back every this long (sustained max 10 Hz).
pub(super) const WORLD_GAME_REFILL: Duration = Duration::from_millis(100);

/// Token bucket of a connection's `world_game` broadcasts: [`WORLD_GAME_BURST`] at once,
/// then one per [`WORLD_GAME_REFILL`]; events beyond it are dropped silently. A burst lets
/// the few events of one game moment through (an answer and a tag) without raising the
/// sustained rate.
#[derive(Debug, Clone, Copy)]
pub(super) struct GameBucket {
    tokens: u32,
    /// When `tokens` was last brought up to date (refills are counted from it).
    at: Instant,
}

impl GameBucket {
    /// A full bucket.
    pub(super) fn full(now: Instant) -> Self {
        Self {
            tokens: WORLD_GAME_BURST,
            at: now,
        }
    }

    /// Takes a token if one is left at `now`.
    pub(super) fn take(&mut self, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.at);
        let refill = elapsed.as_nanos() / WORLD_GAME_REFILL.as_nanos();
        if refill > 0 {
            let add = u32::try_from(refill).unwrap_or(u32::MAX);
            self.tokens = self.tokens.saturating_add(add).min(WORLD_GAME_BURST);
            self.at = if self.tokens == WORLD_GAME_BURST {
                now
            } else {
                // Keep the part of a period already elapsed (add < BURST here).
                self.at + WORLD_GAME_REFILL * add
            };
        }
        if self.tokens == 0 {
            return false;
        }
        self.tokens -= 1;
        true
    }
}

fn reject(status: StatusCode, reason: &'static str) -> Response {
    metrics::counter!("rt_handshakes_total", "result" => reason).increment(1);
    info!(reason, "handshake rejected");
    (status, reason).into_response()
}

struct HandshakeTimer(std::time::Instant);

impl Drop for HandshakeTimer {
    fn drop(&mut self) {
        metrics::histogram!("rt_handshake_duration_seconds").record(self.0.elapsed().as_secs_f64());
    }
}

pub async fn handler(
    State(app): State<AppState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let _timer = HandshakeTimer(std::time::Instant::now());
    if app.draining.load(Ordering::Acquire) {
        return reject(StatusCode::SERVICE_UNAVAILABLE, "draining");
    }
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !auth::origin_allowed(origin, &app.cfg.security.allowed_origins) {
        return reject(StatusCode::FORBIDDEN, "origin");
    }

    let cookies = headers.get_all(header::COOKIE).iter().map(|v| v.as_bytes());
    // Accept up to 4 distinct valid-format session tokens in case a sibling subdomain or
    // older path tossed a stale/malformed cookie of the same name ahead of ours.
    let mut seen_tokens: Vec<&str> = Vec::new();
    for raw in auth::cookie_values_bytes(cookies, &app.cfg.security.cookie_name) {
        if let Some(tok) = auth::valid_token(raw)
            && !seen_tokens.contains(&tok)
        {
            seen_tokens.push(tok);
            if seen_tokens.len() >= 4 {
                break;
            }
        }
    }
    let hashes: Vec<String> = seen_tokens.into_iter().map(auth::token_hash).collect();
    if hashes.is_empty() {
        return reject(StatusCode::UNAUTHORIZED, "unauthorized");
    }

    let lookup = tokio::time::timeout(Duration::from_secs(2), async {
        let sessions = app.store.sessions(&hashes).await?;
        Ok::<_, fred::prelude::Error>(
            hashes
                .into_iter()
                .zip(sessions)
                .find_map(|(h, s)| s.map(|s| (h, s))),
        )
    })
    .await;
    let (hash, session) = match lookup {
        Ok(Ok(Some(found))) => found,
        Ok(Ok(None)) => return reject(StatusCode::UNAUTHORIZED, "unauthorized"),
        Ok(Err(e)) => {
            warn!(error = %e, "valkey error during handshake");
            return reject(StatusCode::SERVICE_UNAVAILABLE, "unavailable");
        }
        Err(_) => return reject(StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    };

    let registration = match app.registry.register(session.uid, &hash) {
        Ok(r) => r,
        Err(RegisterError::UserFull) => return reject(StatusCode::TOO_MANY_REQUESTS, "user_full"),
        Err(RegisterError::InstanceFull) => {
            return reject(StatusCode::SERVICE_UNAVAILABLE, "instance_full");
        }
    };
    // Re-check after registration: shutdown sets `draining` (SeqCst) before `close_all`,
    // so a connection that raced past the initial check and registered after `close_all`
    // is rejected here instead of missing the shutdown signal.
    if app.draining.load(Ordering::SeqCst) {
        drop(registration);
        return reject(StatusCode::SERVICE_UNAVAILABLE, "draining");
    }

    metrics::counter!("rt_handshakes_total", "result" => "ok").increment(1);
    let max = app.cfg.limits.max_message_bytes;
    // Regular messages stay capped at `max_message_bytes` (checked in `dispatch`);
    // `draft_image_put` / `draft_image` need room for a 256 KiB base64 payload (~350 KiB).
    let wire_max = if max >= 64 * 1024 {
        max.max(crate::drafts::MAX_IMAGE_FRAME_BYTES)
    } else {
        max
    };
    // Keep the outbound write buffer ceiling large enough for 256 KiB pasted images and
    // capped Presence frames even when an operator configures a smaller inbound `max_message_bytes`.
    let max_write_buf = crate::drafts::MAX_IMAGE_FRAME_BYTES.max(wire_max) + 64 * 1024;
    // Small buffers: tungstenite's defaults (128 KiB read + 128 KiB write per socket)
    // cost ~3 GiB at 20 000 connections, while messages are small. The read buffer grows
    // when a larger message arrives (up to max_message_size).
    ws.max_message_size(wire_max)
        .max_frame_size(wire_max)
        .read_buffer_size(4 * 1024)
        .write_buffer_size(0)
        .max_write_buffer_size(max_write_buf)
        .on_upgrade(move |socket| run::serve(app, registration, hash, session, socket))
}

/// A room this connection joined (`sub`).
struct Joined {
    /// Flags GLPI computed for this session; filter the item's events.
    grant: Grant,
    since: u64,
    /// Set by `regrant`: no event until the client subscribes again, removed at this deadline.
    stale_until: Option<Instant>,
    /// Answer being written in this room's timeline.
    composing: Option<String>,
    /// Whether this connection ever attempted to acquire a lock in this room (skips lock release
    /// Valkey round-trips on leave/disconnect for read-only viewers).
    has_locked: bool,
    /// True when a transient Valkey error prevented full lock/draft downgrade enforcement;
    /// forces the next `resync` retry to re-check locks and active drafts against `grant`.
    pending_downgrade: bool,
}

struct Connection {
    app: AppState,
    /// Dropped last: the registry then forgets the connection.
    reg: Registration,
    /// `reg.id`, as lock and draft holders name it.
    conn: String,
    /// The session token's hash: the key of its grants in Valkey.
    hash: String,
    session: Session,
    rooms: HashMap<Room, Joined>,
    /// Items whose presence this connection follows from a list page.
    watched: HashSet<Room>,
    /// Tab activity reported by the client (active until told otherwise), shared with
    /// the hub to target notifications.
    active: Arc<AtomicBool>,
    /// Where the hub sends this connection's events and notifications.
    ev_tx: mpsc::Sender<Delivery>,
    out: Outbox,
    limiter: DefaultDirectRateLimiter,
    violations: u32,
    /// Pending retry for a `resync` that failed to re-validate grants while Valkey was down.
    resync_retry: Option<(Instant, Duration)>,
    /// Last time this connection broadcast a `world_move` frame (20 Hz throttle).
    last_world_move: Option<Instant>,
    /// Rate of this connection's `world_game` broadcasts (None: full, nothing sent yet).
    world_game_bucket: Option<GameBucket>,
}

impl Connection {
    fn parse_room(&self, raw: &str) -> Option<Room> {
        Room::parse(raw, &self.app.cfg.security.allowed_itemtypes)
    }

    /// A joined editable item room whose grant is current (no pending regrant).
    fn usable(&self, raw: &str) -> Option<(Room, Grant)> {
        let r = self.parse_room(raw).filter(|r| !r.is_world())?;
        let j = self.rooms.get(&r).filter(|j| j.stale_until.is_none())?;
        Some((r, j.grant.clone()))
    }

    /// Identity broadcast in `world_peer`, pre-anonymized when the recipient has `anon_view`.
    fn world_user(&self, anon_view: bool) -> WorldUser {
        if anon_view && let Some(anon) = &self.session.anon {
            return WorldUser {
                id: self.session.uid,
                name: anon.name.clone(),
                avatar: anon.avatar.clone(),
            };
        }
        WorldUser {
            id: self.session.uid,
            name: self.session.name.clone(),
            avatar: self.session.avatar.clone(),
        }
    }

    /// GLPI's grant for `r` if it allows reading the item.
    async fn read_grant(&self, r: &Room) -> Result<Option<Grant>, fred::prelude::Error> {
        Ok(self
            .app
            .store
            .grant(&self.hash, r)
            .await?
            .filter(|g| g.has("read")))
    }

    fn is_active(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    /// This connection's presence entry in a room.
    fn entry(&self, since: u64, composing: Option<String>, draft_kinds: Option<u8>) -> Entry {
        Entry {
            uid: self.session.uid,
            name: self.session.name.clone(),
            since,
            active: self.is_active(),
            avatar: self.session.avatar.clone(),
            composing,
            anon: self.session.anon.clone(),
            draft_kinds,
        }
    }

    /// This connection as the holder of a lock or a draft.
    fn holder(&self) -> Holder {
        locks::holder(
            self.reg.id,
            self.session.uid,
            &self.session.name,
            self.session.avatar.clone(),
            self.session.anon.clone(),
        )
    }

    fn error(&self, code: ErrorCode, message: &str, id: Option<u32>) -> Flow {
        metrics::counter!("rt_errors_total", "code" => code.as_str()).increment(1);
        self.out.send(
            &ServerMsg::Error {
                code,
                message: message.to_string(),
            },
            id,
        )
    }

    /// Valkey did not answer: the client may try again.
    fn unavailable(&self, id: Option<u32>) -> Flow {
        self.error(ErrorCode::Internal, "temporarily unavailable", id)
    }
}

#[cfg(test)]
mod game_bucket_tests {
    use super::*;

    #[test]
    fn burst_then_one_per_refill() {
        let t0 = Instant::now();
        let mut b = GameBucket::full(t0);
        assert!(b.take(t0) && b.take(t0) && b.take(t0), "a burst of 3");
        assert!(!b.take(t0), "the 4th within the window is dropped");
        let ms = |n: u64| t0 + Duration::from_millis(n);
        assert!(!b.take(ms(99)));
        assert!(b.take(ms(100)), "one token per 100 ms");
        assert!(!b.take(ms(150)));
        assert!(b.take(ms(200)));
        // Sustained: never more than one per 100 ms after the burst.
        let mut sent = 0;
        for i in 0..100u64 {
            if b.take(ms(200 + i * 10)) {
                sent += 1;
            }
        }
        assert_eq!(sent, 9, "10 Hz sustained over 990 ms");
        // A long rest refills to the burst size, no more.
        let later = ms(10_000);
        assert!(b.take(later) && b.take(later) && b.take(later));
        assert!(!b.take(later));
    }

    #[test]
    fn partial_periods_are_kept() {
        let t0 = Instant::now();
        let mut b = GameBucket::full(t0);
        for _ in 0..3 {
            assert!(b.take(t0));
        }
        let ms = |n: u64| t0 + Duration::from_millis(n);
        assert!(b.take(ms(150)), "one refill at 100 ms");
        assert!(
            b.take(ms(200)),
            "the 150 ms check kept the 50 ms already elapsed"
        );
    }
}
