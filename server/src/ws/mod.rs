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
/// Minimum interval between broadcast `world_game` events per connection (max 10 Hz).
pub(super) const WORLD_GAME_MIN_INTERVAL: Duration = Duration::from_millis(100);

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
    /// Last time this connection broadcast a `world_game` event (10 Hz throttle).
    last_world_game: Option<Instant>,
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
