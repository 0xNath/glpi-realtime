//! A connection's life: its loop over the socket, the hub and its timers, the dispatch
//! of client messages, and what it leaves behind when it ends.

use std::collections::{HashMap, HashSet};
use std::num::NonZeroU32;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, Utf8Bytes, WebSocket};
use futures_util::StreamExt;
use futures_util::stream::SplitStream;
use governor::{Quota, RateLimiter};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::info;

use super::Connection;
use super::outbox::{self, End, Flow};
use crate::events::Delivery;
use crate::protocol::{self, ByeReason, ClientMsg, Decoded, ErrorCode, ServerMsg, UserInfo};
use crate::registry::Registration;
use crate::server::AppState;
use crate::store::Session;

pub(super) async fn serve(
    app: AppState,
    reg: Registration,
    hash: String,
    session: Session,
    socket: WebSocket,
) {
    let limits = &app.cfg.limits;
    let (ev_tx, mut ev_rx) = mpsc::channel(limits.outbound_queue);
    let (sink, mut stream) = socket.split();
    let (out, writer) = outbox::spawn(sink, limits.outbound_queue, session.anon_view);
    let limiter = RateLimiter::direct(
        Quota::per_second(nz(limits.messages_per_second)).allow_burst(nz(limits.burst)),
    );
    let active = Arc::new(AtomicBool::new(true));
    app.hub.add_user(
        session.uid,
        reg.id,
        ev_tx.clone(),
        Arc::clone(&active),
        out.anon_view(),
    );
    let mut conn = Connection {
        conn: reg.id.to_string(),
        app,
        reg,
        hash,
        session,
        rooms: HashMap::new(),
        watched: HashSet::new(),
        active,
        ev_tx,
        out,
        limiter,
        violations: 0,
        resync_retry: None,
        last_world_move: None,
        world_game_bucket: None,
    };
    let end = conn.run(&mut stream, &mut ev_rx).await;
    conn.finish(end, writer).await;
}

impl Connection {
    async fn run(
        &mut self,
        stream: &mut SplitStream<WebSocket>,
        ev_rx: &mut mpsc::Receiver<Delivery>,
    ) -> End {
        let idle = Duration::from_secs(self.app.cfg.limits.idle_timeout_secs);
        let ping_interval = self.app.cfg.limits.ping_interval_secs;
        let mut ping = tokio::time::interval(Duration::from_secs(ping_interval));
        ping.tick().await;
        let mut last_seen = Instant::now();
        let mut close_rx = self.reg.close.clone();

        info!(conn = %self.reg.id, uid = self.session.uid, "connection opened");
        let hello = ServerMsg::Hello {
            conn: self.conn.clone(),
            user: UserInfo {
                id: self.session.uid,
                name: self.session.name.clone(),
            },
            ping_interval,
            lock_ttl: self.app.locks.ttl_secs(),
        };
        if let Err(end) = self.out.send(&hello, None) {
            return end;
        }

        loop {
            let stale_deadline = self.rooms.values().filter_map(|j| j.stale_until).min();
            let resync_deadline = self.resync_retry.map(|(t, _)| t);
            let flow = tokio::select! {
                biased;
                _ = close_rx.changed() => Err(End::Bye(close_rx.borrow().unwrap_or(ByeReason::Shutdown))),
                Some(d) = ev_rx.recv() => self.deliver(d).await,
                _ = sleep_until(stale_deadline) => self.expire_stale().await,
                _ = sleep_until(resync_deadline) => self.retry_resync().await,
                _ = ping.tick() => {
                    if last_seen.elapsed() > idle {
                        Err(End::Bye(ByeReason::Idle))
                    } else {
                        self.out.push(Message::Ping(Default::default()))
                    }
                }
                frame = stream.next() => match frame {
                    None | Some(Err(_) | Ok(Message::Close(_))) => Err(End::Gone),
                    Some(Ok(msg)) => {
                        last_seen = Instant::now();
                        self.on_frame(msg).await
                    }
                },
            };
            if let Err(end) = flow {
                return end;
            }
        }
    }

    async fn on_frame(&mut self, msg: Message) -> Flow {
        match msg {
            Message::Text(text) => {
                if let Some(flow) = self.check_rate_limit() {
                    return flow;
                }
                self.dispatch(&text).await
            }
            Message::Binary(_) => {
                if let Some(flow) = self.check_rate_limit() {
                    return flow;
                }
                self.error(
                    ErrorCode::BadRequest,
                    "binary frames are not supported yet",
                    None,
                )
            }
            Message::Ping(_) | Message::Pong(_) => {
                if let Some(flow) = self.check_rate_limit() {
                    return flow;
                }
                Ok(())
            }
            Message::Close(_) => Ok(()),
        }
    }

    /// Applies per-connection and per-user rate limits to every incoming client frame.
    /// Returns `Some(flow)` if the frame was rejected (rate_limited or policy close).
    fn check_rate_limit(&mut self) -> Option<Flow> {
        metrics::counter!("rt_messages_in_total").increment(1);
        let allowed = self.limiter.check().is_ok()
            && self.app.user_limiter.check_key(&self.session.uid).is_ok();
        if allowed {
            None
        } else {
            self.violations += 1;
            if self.violations > self.app.cfg.limits.max_violations {
                Some(Err(End::Bye(ByeReason::Policy)))
            } else {
                Some(self.error(ErrorCode::RateLimited, "slow down", None))
            }
        }
    }

    /// Charges additional rate-limit tokens for high-fan-out messages (`watch`, `activity`)
    /// beyond the 1 token already consumed by [`on_frame`], preventing 50×–200× amplification.
    pub(super) fn charge_extra_tokens(&mut self, extra: u32, id: Option<u32>) -> Option<Flow> {
        if extra == 0 {
            return None;
        }
        // Cap per-message extra cost at `burst.saturating_sub(1)` so a single legitimate
        // large watch/activity frame succeeds on a fresh bucket, while repeated floods still
        // drain the bucket proportionally and trip RateLimited / Policy immediately.
        let conn_cost = extra.min(self.app.cfg.limits.burst.saturating_sub(1));
        let user_cost = extra.min(self.app.cfg.limits.user_burst.saturating_sub(1));
        let allowed = (conn_cost == 0
            || self
                .limiter
                .check_n(nz(conn_cost))
                .is_ok_and(|res| res.is_ok()))
            && (user_cost == 0
                || self
                    .app
                    .user_limiter
                    .check_key_n(&self.session.uid, nz(user_cost))
                    .is_ok_and(|res| res.is_ok()));
        if allowed {
            None
        } else {
            self.violations += 1;
            if self.violations > self.app.cfg.limits.max_violations {
                Some(Err(End::Bye(ByeReason::Policy)))
            } else {
                Some(self.error(ErrorCode::RateLimited, "slow down", id))
            }
        }
    }

    async fn dispatch(&mut self, text: &str) -> Flow {
        if text.len() > self.app.cfg.limits.max_message_bytes {
            #[derive(serde::Deserialize)]
            struct TypeHead<'a> {
                t: Option<&'a str>,
                id: Option<u32>,
            }
            let head: Option<TypeHead<'_>> = serde_json::from_str(text).ok();
            if head.as_ref().and_then(|h| h.t) != Some("draft_image_put") {
                return self.error(
                    ErrorCode::TooLarge,
                    "message too large",
                    head.and_then(|h| h.id),
                );
            }
        }
        let env = match protocol::decode(text) {
            Decoded::Ok(env) => env,
            Decoded::Err(code, message, id) => return self.error(code, &message, id),
        };
        let id = env.id;
        match env.msg {
            ClientMsg::Ping {} => self.out.send(&ServerMsg::Pong {}, id),
            ClientMsg::Activity { active } => self.set_active(active).await,
            ClientMsg::Sub { room } => self.subscribe(room, id).await,
            ClientMsg::Unsub { room } => self.unsubscribe(room, id).await,
            ClientMsg::Watch { rooms } => self.watch(&rooms, id).await,
            ClientMsg::Lock {
                room,
                force,
                scope,
                reason,
            } => self.lock(&room, scope, force, reason, id).await,
            ClientMsg::Unlock { room, scope } => self.unlock(&room, scope, id).await,
            ClientMsg::Compose { room, kind } => self.compose(&room, kind, id).await,
            ClientMsg::WorldMove {
                x,
                y,
                z,
                yaw,
                emote,
            } => self.world_move(x, y, z, yaw, emote, id),
            ClientMsg::WorldGame { m, k, a } => self.world_game(m, k, a, id),
            ClientMsg::Draft {
                room,
                kind,
                draft_id,
                html,
                private,
                meta,
            } => {
                self.draft_write(&room, kind, draft_id, html, private, meta, id)
                    .await
            }
            ClientMsg::DraftPatch {
                room,
                kind,
                draft_id,
                base_rev,
                prefix,
                suffix,
                insert,
                private,
                meta,
            } => {
                self.draft_patch(
                    &room, kind, draft_id, base_rev, prefix, suffix, insert, private, meta, id,
                )
                .await
            }
            ClientMsg::DraftEnd {
                room,
                kind,
                draft_id,
            } => self.draft_end(&room, kind, draft_id, id).await,
            ClientMsg::DraftWatch {
                room,
                kind,
                draft_id,
                on,
            } => self.draft_watch(&room, kind, draft_id, on, id).await,
            ClientMsg::DraftTake {
                room,
                kind,
                draft_id,
            } => self.draft_take(&room, kind, draft_id, id).await,
            ClientMsg::DraftRequest {
                room,
                kind,
                draft_id,
            } => self.draft_request(&room, kind, draft_id, id).await,
            ClientMsg::DraftHandoff {
                room,
                kind,
                draft_id,
                to_conn,
            } => self.draft_handoff(&room, kind, draft_id, to_conn, id).await,
            ClientMsg::DraftImagePut {
                room,
                kind,
                draft_id,
                image_id,
                mime,
                data,
            } => {
                self.draft_image_put(&room, kind, draft_id, image_id, mime, data, id)
                    .await
            }
            ClientMsg::DraftImageGet {
                room,
                kind,
                draft_id,
                image_id,
            } => {
                self.draft_image_get(&room, kind, draft_id, image_id, id)
                    .await
            }
        }
    }

    /// `activity`: shown in this connection's presence in every room it joined.
    async fn set_active(&mut self, active: bool) -> Flow {
        if self.active.load(Ordering::Relaxed) == active {
            return Ok(());
        }
        let extra = (self.rooms.len().div_ceil(10)).saturating_sub(1) as u32;
        if let Some(flow) = self.charge_extra_tokens(extra, None) {
            return flow;
        }
        self.active.store(active, Ordering::Relaxed);
        let updates: Vec<_> = self
            .rooms
            .iter()
            .map(|(room, j)| {
                let mask = if j.stale_until.is_some() {
                    0
                } else {
                    crate::drafts::allowed_kinds_mask(&j.grant)
                };
                (
                    room.clone(),
                    self.entry(j.since, j.composing.clone(), Some(mask)),
                )
            })
            .collect();
        self.app.presence.update_many(updates, self.reg.id).await;
        for room in self.rooms.keys() {
            self.app.drafts.writer_left(room, &self.conn, false).await;
        }
        Ok(())
    }

    /// Detaches local state and delivers `bye` + Close immediately (never blocked by Valkey
    /// during shutdown or outages), then cleans up Valkey presence/locks/drafts before dropping
    /// the registry slot.
    async fn finish(mut self, end: End, writer: JoinHandle<()>) {
        // 1. Synchronously detach from every local in-memory map (zero awaits).
        self.app.hub.remove_user(self.session.uid, self.reg.id);
        for r in std::mem::take(&mut self.watched) {
            self.unwatch(&r);
        }
        let mut to_cleanup = Vec::with_capacity(self.rooms.len());
        for (room, j) in std::mem::take(&mut self.rooms) {
            self.app.hub.leave(&room, self.reg.id);
            if !self.app.hub.has_room(&room) {
                self.app.locks.forget(&room);
                self.app.drafts.forget_room(&room);
            }
            self.app.presence.detach_local(&room, self.reg.id);
            self.app.drafts.unwatch_all(&room, self.reg.id);
            to_cleanup.push((room, j.has_locked));
        }
        let reason = end.label();
        metrics::counter!("rt_disconnects_total", "reason" => reason).increment(1);
        info!(conn = %self.reg.id, uid = self.session.uid, reason, "connection closed");

        // 2. Deliver Bye + Close and tear down the socket writer immediately so clients see a
        // clean shutdown/revocation even if Valkey is slow or unreachable.
        let Self {
            app,
            reg,
            conn,
            out,
            ..
        } = self;
        match end {
            End::Gone | End::Slow | End::Bye(ByeReason::Slow) => {
                drop(out);
                writer.abort();
            }
            End::Bye(r) => {
                let _ = out.send(&ServerMsg::Bye { reason: r }, None);
                let _ = out.push(Message::Close(Some(CloseFrame {
                    code: r.close_code(),
                    reason: Utf8Bytes::from_static(r.label()),
                })));
                drop(out);
                // Leave the client a moment to read `bye`, but abort on timeout so a dead peer
                // never leaks a detached writer task or socket FD.
                let abort = writer.abort_handle();
                if tokio::time::timeout(Duration::from_secs(2), writer)
                    .await
                    .is_err()
                {
                    abort.abort();
                }
            }
        }

        // 3. Perform remote Valkey cleanup bounded by COMMAND_TIMEOUT so a blackholed Valkey
        // cannot pin `reg` (connection slots / graceful drain) for minutes across 50 rooms.
        let draining = app.draining.load(Ordering::Acquire);
        let _ = tokio::time::timeout(crate::store::COMMAND_TIMEOUT, async {
            for (room, had_lock) in to_cleanup {
                if had_lock {
                    app.locks.release_all(&room, &conn).await;
                }
                app.presence.cleanup_remote(&room, reg.id, !draining).await;
                app.drafts.writer_left(&room, &conn, true).await;
            }
        })
        .await;
        drop(reg);
    }
}

async fn sleep_until(deadline: Option<Instant>) {
    match deadline {
        Some(t) => tokio::time::sleep_until(t).await,
        None => std::future::pending().await,
    }
}

fn nz(n: u32) -> NonZeroU32 {
    NonZeroU32::new(n).unwrap_or(NonZeroU32::MIN)
}
