//! Rooms: joining (with GLPI's grant), leaving, following from list pages, and the
//! events, regrants and resyncs the hub delivers for them.

use std::collections::HashSet;
use std::time::Duration;

use tokio::time::Instant;
use tracing::{info, warn};

use super::outbox::{End, Flow};
use super::{Connection, Joined, WORLD_GAME_MIN_INTERVAL, WORLD_MOVE_MIN_INTERVAL};
use crate::drafts;
use crate::events::{self, Batch, Delivery};
use crate::locks::{self, Scope};
use crate::presence;
use crate::protocol::{self, ByeReason, ErrorCode, Room, ServerMsg};
use crate::store::Grant;

struct GrantRefresh {
    was_stale: bool,
    downgrade_ok: bool,
    mask_changed: bool,
    presence: Option<(u64, Option<String>)>,
}

impl Connection {
    /// `sub`: join a room GLPI granted `read` on; then the client is told who is there,
    /// who edits what, and which shared drafts it may follow.
    pub(super) async fn subscribe(&mut self, room: String, id: Option<u32>) -> Flow {
        let Some(r) = self.parse_room(&room) else {
            return self.error(ErrorCode::BadRequest, "unknown room", id);
        };
        if self.rooms.contains_key(&r) {
            return self.resubscribe(r, room, id).await;
        }
        if self.rooms.len() >= self.app.cfg.limits.max_rooms_per_connection {
            return self.error(ErrorCode::TooManyRooms, "too many rooms", id);
        }
        let _ = self.refresh_session().await?;
        // Register in the hub BEFORE reading the grant from Valkey so any concurrent `regrant`
        // published while `read_grant` is in flight queues on `ev_tx` instead of slipping past.
        self.app
            .hub
            .join_pending(&r, self.reg.id, self.ev_tx.clone(), self.out.anon_view());
        let grant = match self.read_grant(&r).await {
            Ok(Some(g)) => g,
            Ok(None) => {
                self.app.hub.leave(&r, self.reg.id);
                if !self.app.hub.has_room(&r) {
                    self.app.locks.forget(&r);
                    self.app.drafts.forget_room(&r);
                }
                info!(conn = %self.reg.id, uid = self.session.uid, room = %r, "subscription refused: no grant");
                return self.error(ErrorCode::Forbidden, "no grant for this room", id);
            }
            Err(e) => {
                self.app.hub.leave(&r, self.reg.id);
                if !self.app.hub.has_room(&r) {
                    self.app.locks.forget(&r);
                    self.app.drafts.forget_room(&r);
                }
                warn!(error = %e, "valkey error while reading grant");
                return self.unavailable(id);
            }
        };
        info!(conn = %self.reg.id, uid = self.session.uid, room = %r, "subscribed");
        let since = presence::now();
        self.rooms.insert(
            r.clone(),
            Joined {
                grant: grant.clone(),
                since,
                stale_until: None,
                composing: None,
                has_locked: false,
                pending_downgrade: false,
            },
        );
        self.app.hub.update_grant(&r, self.reg.id, grant.clone());
        self.out.send(&ServerMsg::Subscribed { room }, id)?;
        self.app
            .presence
            .join(
                &r,
                self.reg.id,
                self.entry(since, None, Some(drafts::allowed_kinds_mask(&grant))),
                self.out.sender(),
                self.out.anon_view(),
            )
            .await;
        self.send_room_snapshot(&r, &grant).await
    }

    /// Sends current lock states and allowed shared draft summaries for `r`.
    async fn send_room_snapshot(&self, r: &Room, grant: &Grant) -> Flow {
        if r.is_world() {
            return Ok(());
        }
        for scope in Scope::ALL {
            if let Some(msg) = self.app.locks.state(r, scope).await {
                self.out.send(&msg, None)?;
            }
        }
        for (kind, msg) in self.app.drafts.infos(r, self.out.is_anon_view()).await {
            if kind.allows(grant) {
                self.out.send(&msg, None)?;
            }
        }
        Ok(())
    }

    /// Re-reads `rt:s:{hash}` so group membership, `anon_view`, and `anon` changes made by
    /// GLPI take effect without requiring a disconnect; returns `End::Bye(Revoked)` if gone.
    async fn refresh_session(&mut self) -> Result<bool, End> {
        match self.app.store.session(&self.hash).await {
            Ok(Some(fresh)) => {
                if fresh.uid != self.session.uid {
                    return Err(End::Bye(ByeReason::Revoked));
                }
                let anon_changed = fresh.anon != self.session.anon
                    || fresh.name != self.session.name
                    || fresh.avatar != self.session.avatar;
                self.out.set_anon_view(fresh.anon_view);
                self.session = fresh;
                if anon_changed {
                    let updates: Vec<(Room, crate::presence::Entry)> = self
                        .rooms
                        .iter()
                        .map(|(r, j)| {
                            let mask = if j.stale_until.is_some() {
                                0
                            } else {
                                drafts::allowed_kinds_mask(&j.grant)
                            };
                            (
                                r.clone(),
                                self.entry(j.since, j.composing.clone(), Some(mask)),
                            )
                        })
                        .collect();
                    self.app.presence.update_many(updates, self.reg.id).await;
                }
                Ok(true)
            }
            Ok(None) => Err(End::Bye(ByeReason::Revoked)),
            Err(_) => Ok(false),
        }
    }

    /// `sub` on a room already joined: re-reads the session and grant (after `regrant`, or
    /// to pick up new flags). Without a grant any more, the connection leaves the room.
    async fn resubscribe(&mut self, r: Room, room: String, id: Option<u32>) -> Flow {
        let _ = self.refresh_session().await?;
        match self.read_grant(&r).await {
            Ok(Some(g)) => {
                let res = self.apply_refreshed_grant(&r, &g, true).await;
                if !res.downgrade_ok {
                    self.schedule_resync_retry();
                }
                self.out.send(&ServerMsg::Subscribed { room }, id)?;
                if let Some((since, composing)) = res.presence {
                    let entry = self.entry(since, composing, Some(drafts::allowed_kinds_mask(&g)));
                    if res.was_stale {
                        self.app.presence.resume(&r, self.reg.id, entry).await;
                    } else {
                        self.app.presence.update(&r, self.reg.id, entry).await;
                    }
                }
                if res.was_stale {
                    self.send_room_snapshot(&r, &g).await?;
                }
                Ok(())
            }
            Ok(None) => {
                info!(conn = %self.reg.id, uid = self.session.uid, room = %r, "grant gone: leaving room");
                self.leave(&r).await;
                self.error(ErrorCode::Forbidden, "no grant for this room", id)
            }
            Err(e) => {
                warn!(error = %e, "valkey error while reading grant");
                self.unavailable(id)
            }
        }
    }

    pub(super) async fn unsubscribe(&mut self, room: String, id: Option<u32>) -> Flow {
        if let Some(r) = self.parse_room(&room) {
            self.leave(&r).await;
        }
        self.out
            .send(&ServerMsg::Unsubscribed { room, reason: None }, id)
    }

    async fn leave(&mut self, r: &Room) {
        if let Some(j) = self.rooms.remove(r) {
            if r.is_world() {
                self.last_world_move = None;
                self.last_world_game = None;
            }
            self.release(r, j.has_locked).await;
        }
    }

    /// `world_move`: ephemeral 3D position and optional emote broadcast to other `"World:0"`
    /// subscribers (zero Valkey writes; throttled to max 20 Hz per connection).
    pub(super) fn world_move(
        &mut self,
        x: f32,
        y: f32,
        z: f32,
        yaw: f32,
        emote: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        let world = Room::world();
        if !self
            .rooms
            .get(&world)
            .is_some_and(|j| j.stale_until.is_none())
        {
            return self.error(ErrorCode::Forbidden, "not subscribed", id);
        }
        if !protocol::valid_world_coords(x, y, z, yaw) {
            return self.error(ErrorCode::BadRequest, "invalid coordinates", id);
        }
        if !protocol::valid_world_emote(emote.as_deref()) {
            return self.error(ErrorCode::BadRequest, "unknown emote", id);
        }
        let now = Instant::now();
        if self
            .last_world_move
            .is_some_and(|prev| now.saturating_duration_since(prev) < WORLD_MOVE_MIN_INTERVAL)
        {
            return Ok(());
        }
        self.last_world_move = Some(now);
        // Normalize -0.0 to 0.0 for clean wire serialization.
        let (x, y, z, yaw) = (x + 0.0, y + 0.0, z + 0.0, yaw + 0.0);
        let conn = &self.conn;
        self.app
            .hub
            .broadcast_ephemeral_except(&world, self.reg.id, |anon_view| {
                protocol::encode(
                    &ServerMsg::WorldPeer {
                        conn: conn.clone(),
                        user: self.world_user(anon_view),
                        x,
                        y,
                        z,
                        yaw,
                        emote: emote.clone(),
                    },
                    None,
                )
            });
        Ok(())
    }

    /// `world_game`: ephemeral mini-game event broadcast to other `"World:0"` subscribers
    /// (zero Valkey writes; throttled to max 10 Hz per connection).
    pub(super) fn world_game(
        &mut self,
        m: String,
        k: String,
        a: Vec<i32>,
        id: Option<u32>,
    ) -> Flow {
        let world = Room::world();
        if !self
            .rooms
            .get(&world)
            .is_some_and(|j| j.stale_until.is_none())
        {
            return self.error(ErrorCode::Forbidden, "not subscribed", id);
        }
        if !protocol::valid_world_game(&m, &k, &a) {
            return self.error(ErrorCode::BadRequest, "invalid game event", id);
        }
        let now = Instant::now();
        if self
            .last_world_game
            .is_some_and(|prev| now.saturating_duration_since(prev) < WORLD_GAME_MIN_INTERVAL)
        {
            return Ok(());
        }
        self.last_world_game = Some(now);
        let conn = &self.conn;
        self.app
            .hub
            .broadcast_ephemeral_except(&world, self.reg.id, |anon_view| {
                protocol::encode(
                    &ServerMsg::WorldGamePeer {
                        conn: conn.clone(),
                        user: self.world_user(anon_view),
                        m: m.clone(),
                        k: k.clone(),
                        a: a.clone(),
                    },
                    None,
                )
            });
        Ok(())
    }

    /// What this connection holds in a room it left: its membership, locks, presence
    /// and drafts.
    pub(super) async fn release(&self, r: &Room, had_lock: bool) {
        self.app.hub.leave(r, self.reg.id);
        if had_lock {
            self.app.locks.release_all(r, &self.conn).await;
        }
        if !self.app.hub.has_room(r) {
            self.app.locks.forget(r);
            self.app.drafts.forget_room(r);
        }
        self.app.presence.leave(r, self.reg.id).await;
        // After presence: our drafts are then seen as left, ready to be taken over.
        self.app.drafts.unwatch_all(r, self.reg.id);
        self.app.drafts.writer_left(r, &self.conn, true).await;
    }

    /// `watch`: presence of list rows, for items this session may read.
    pub(super) async fn watch(&mut self, rooms: &[String], id: Option<u32>) -> Flow {
        // Re-read rt:s:{hash} so active-entity anon_view changes and session revocations take
        // effect on list pages without waiting for a reconnect or revocation sweep.
        let _ = self.refresh_session().await?;
        let max = self.app.cfg.limits.max_watched_rooms;
        let mut seen: HashSet<Room> = HashSet::with_capacity(rooms.len().min(max));
        let mut wanted: Vec<Room> = Vec::with_capacity(rooms.len().min(max));
        for raw in rooms {
            if wanted.len() >= max {
                break;
            }
            if let Some(r) = self.parse_room(raw)
                && !r.is_world()
                // Do not allow re-watching a room currently waiting on `regrant`.
                && !self.rooms.get(&r).is_some_and(|j| j.stale_until.is_some())
                && seen.insert(r.clone())
            {
                wanted.push(r);
            }
        }
        let extra = (wanted.len().div_ceil(10)).saturating_sub(1) as u32;
        if let Some(flow) = self.charge_extra_tokens(extra, id) {
            return flow;
        }
        let provisional: Vec<Room> = wanted
            .iter()
            .filter(|r| !self.watched.contains(*r))
            .cloned()
            .collect();
        metrics::counter!("rt_watch_total").increment(1);
        // Register provisional hub watchers BEFORE reading grants so any `regrant` published
        // while `readable()` is in flight queues `WatchRegrant` on `ev_tx` instead of missing us.
        for r in &provisional {
            self.app.hub.watch(r, self.reg.id, self.ev_tx.clone());
        }
        let readable = match self.app.store.readable(&self.hash, &wanted).await {
            Ok(v) => v,
            Err(e) => {
                for r in &provisional {
                    self.app.hub.unwatch(r, self.reg.id);
                }
                warn!(error = %e, "valkey error while reading grants");
                return self.unavailable(id);
            }
        };
        let next: HashSet<Room> = wanted
            .into_iter()
            .zip(readable)
            .filter_map(|(r, ok)| ok.then_some(r))
            .collect();
        for r in &provisional {
            if !next.contains(r) {
                self.app.hub.unwatch(r, self.reg.id);
            }
        }
        for r in self.watched.difference(&next) {
            self.unwatch(r);
        }
        let added: Vec<Room> = next.difference(&self.watched).cloned().collect();
        self.watched = next;
        let mut list: Vec<String> = self.watched.iter().map(Room::to_string).collect();
        list.sort();
        self.out.send(&ServerMsg::Watching { rooms: list }, id)?;
        self.app
            .presence
            .watch_many(&added, self.reg.id, self.out.sender(), self.out.anon_view())
            .await;
        Ok(())
    }

    pub(super) fn unwatch(&self, r: &Room) {
        self.app.presence.unwatch(r, self.reg.id);
        self.app.hub.unwatch(r, self.reg.id);
    }

    /// Something from the hub: item events (filtered with our grant), a notification,
    /// a draft's writer, or a resync.
    pub(super) async fn deliver(&mut self, d: Delivery) -> Flow {
        match d {
            Delivery::Room(room, batch) => self.deliver_batch(&room, &batch).await,
            Delivery::Text(text) => self.out.text(text),
            Delivery::RoomText(room, text) => {
                if self
                    .rooms
                    .get(&room)
                    .is_some_and(|j| j.stale_until.is_none())
                {
                    self.out.text(text)
                } else {
                    Ok(())
                }
            }
            Delivery::EphemeralRoomText(room, text) => {
                if self
                    .rooms
                    .get(&room)
                    .is_some_and(|j| j.stale_until.is_none())
                {
                    self.out.try_text(text);
                }
                Ok(())
            }
            Delivery::DraftFrame(room, text, kind) => {
                // Only to members with a live, non-stale grant allowing that draft kind.
                let ok = self
                    .rooms
                    .get(&room)
                    .is_some_and(|j| j.stale_until.is_none() && kind.allows(&j.grant));
                if ok { self.out.text(text) } else { Ok(()) }
            }
            Delivery::WatchChanged(room, text) => {
                if self.watched.contains(&room) {
                    self.out.text(text)
                } else {
                    Ok(())
                }
            }
            Delivery::Resync => self.resync().await,
            Delivery::WatchRegrant(room, sessions) => {
                if self.watched.contains(&room)
                    && (sessions.is_empty() || sessions.contains(&self.hash))
                {
                    let still_readable = matches!(
                        self.app
                            .store
                            .readable(&self.hash, std::slice::from_ref(&room))
                            .await,
                        Ok(v) if v.first().copied().unwrap_or(false)
                    );
                    if !still_readable {
                        self.watched.remove(&room);
                        self.unwatch(&room);
                    }
                }
                Ok(())
            }
        }
    }

    async fn deliver_batch(&mut self, room: &Room, batch: &Batch) -> Flow {
        let Some(j) = self.rooms.get(room) else {
            return Ok(()); // left meanwhile
        };
        if j.stale_until.is_some() {
            return Ok(());
        }
        // A regrant for other sessions (their user's rights changed) does not concern us.
        if batch.regrant && (batch.sessions.is_empty() || batch.sessions.contains(&self.hash)) {
            return self.regrant(room).await;
        }
        for msg in events::frames_for(
            room,
            batch,
            &j.grant,
            self.session.uid,
            &self.session.groups,
        ) {
            self.out.send(&msg, None)?;
        }
        Ok(())
    }

    /// No more events, drafts or handoffs for `room` until GLPI rewrote our grant and the
    /// browser subscribes again (or the deadline passes, see `expire_stale`).
    async fn regrant(&mut self, room: &Room) -> Flow {
        let timeout = Duration::from_secs(self.app.cfg.events.regrant_timeout_secs);
        let Some(j) = self.rooms.get_mut(room) else {
            return Ok(());
        };
        j.stale_until = Some(Instant::now() + timeout);
        j.composing = None;
        let since = j.since;
        self.app.drafts.unwatch_all(room, self.reg.id);
        self.app.hub.clear_room_grant(room, self.reg.id);
        self.app.presence.set_stale(room, self.reg.id, true);
        if self.watched.remove(room) {
            self.unwatch(room);
        }
        let entry = self.entry(since, None, Some(0));
        self.app.presence.update(room, self.reg.id, entry).await;
        self.out.send(
            &ServerMsg::Regrant {
                room: room.to_string(),
            },
            None,
        )
    }

    /// Messages from GLPI may have been lost (Valkey pub/sub, see `events::Hub::resync`):
    /// the browser re-reads what it shows, and our session and grants are read again, so that
    /// a regrant or session update published meanwhile is not missed.
    async fn resync(&mut self) -> Flow {
        self.resync_inner(true).await
    }

    /// Background retry for a previous [`resync`] whose Valkey reads failed transiently.
    pub(super) async fn retry_resync(&mut self) -> Flow {
        self.resync_inner(false).await
    }

    async fn resync_inner(&mut self, notify_client: bool) -> Flow {
        let refreshed = self.refresh_session().await?;
        if notify_client {
            self.out.send(&ServerMsg::Resync {}, None)?;
        }
        if !refreshed {
            self.schedule_resync_retry();
            return Ok(());
        }
        let mut incomplete = false;
        let rooms: Vec<Room> = self
            .rooms
            .iter()
            .filter(|(_, j)| j.stale_until.is_none())
            .map(|(r, _)| r.clone())
            .collect();
        for room in rooms {
            match self.read_grant(&room).await {
                Ok(Some(g)) => {
                    let res = self.apply_refreshed_grant(&room, &g, false).await;
                    if !res.downgrade_ok {
                        incomplete = true;
                    }
                    if res.mask_changed
                        && let Some((since, composing)) = res.presence
                    {
                        let entry =
                            self.entry(since, composing, Some(drafts::allowed_kinds_mask(&g)));
                        self.app.presence.update(&room, self.reg.id, entry).await;
                    }
                }
                Ok(None) => self.regrant(&room).await?,
                // Valkey unavailable: retry shortly so stale grants cannot survive indefinitely.
                Err(_) => incomplete = true,
            }
        }
        if !self.watched.is_empty() {
            let watched: Vec<Room> = self.watched.iter().cloned().collect();
            match self.app.store.readable(&self.hash, &watched).await {
                Ok(readable) => {
                    for (r, ok) in watched.into_iter().zip(readable) {
                        if !ok {
                            self.watched.remove(&r);
                            self.unwatch(&r);
                        }
                    }
                }
                Err(_) => incomplete = true,
            }
        }
        if incomplete {
            self.schedule_resync_retry();
        } else {
            self.resync_retry = None;
        }
        Ok(())
    }

    /// Updates a joined room's cached grant across connection state, event hub, and draft
    /// watchers, then enforces any lock/draft downgrade cleanup (marking `pending_downgrade`
    /// if a transient Valkey error prevented full cleanup).
    async fn apply_refreshed_grant(
        &mut self,
        r: &Room,
        g: &Grant,
        clear_stale: bool,
    ) -> GrantRefresh {
        let new_mask = drafts::allowed_kinds_mask(g);
        let mut was_stale = false;
        let mut mask_changed = false;
        let mut presence = None;
        let mut downgrade = None;
        if let Some(j) = self.rooms.get_mut(r) {
            if clear_stale {
                was_stale = j.stale_until.take().is_some();
            }
            let old_mask = drafts::allowed_kinds_mask(&j.grant);
            mask_changed = new_mask != old_mask;
            let old_grant = std::mem::replace(&mut j.grant, g.clone());
            downgrade = Some((old_grant, j.has_locked, j.pending_downgrade));
            presence = Some((j.since, j.composing.clone()));
        }
        self.app.hub.update_grant(r, self.reg.id, g.clone());
        self.app.drafts.refresh_grant(r, self.reg.id, g);
        let mut downgrade_ok = true;
        if let Some((old_grant, has_locked, retry_pending)) = downgrade {
            downgrade_ok = self
                .enforce_grant_downgrade(r, &old_grant, g, has_locked, retry_pending)
                .await;
            if let Some(j) = self.rooms.get_mut(r) {
                j.pending_downgrade = !downgrade_ok;
            }
        }
        GrantRefresh {
            was_stale,
            downgrade_ok,
            mask_changed,
            presence,
        }
    }

    /// Releases any held lock whose right was revoked and opens handoff on any active draft
    /// whose kind is no longer permitted after a partial grant downgrade. Returns `false` if a
    /// transient Valkey error prevented full cleanup so the caller schedules a retry.
    async fn enforce_grant_downgrade(
        &self,
        room: &Room,
        old: &Grant,
        new: &Grant,
        has_locked: bool,
        retry_pending: bool,
    ) -> bool {
        let mut ok = true;
        if has_locked {
            let lost_fields = retry_pending
                || (locks::can_hold_lock(old, Scope::Fields, None)
                    && !locks::can_hold_lock(new, Scope::Fields, None))
                || (locks::can_hold_lock(old, Scope::Fields, Some("solution"))
                    && !locks::can_hold_lock(new, Scope::Fields, Some("solution")))
                || (locks::can_hold_lock(old, Scope::Fields, Some("pending"))
                    && !locks::can_hold_lock(new, Scope::Fields, Some("pending")));
            if lost_fields
                && self
                    .app
                    .locks
                    .release_if_unauthorized(room, Scope::Fields, &self.conn, new)
                    .await
                    .is_err()
            {
                ok = false;
            }
            let lost_solution = retry_pending
                || (locks::can_hold_lock(old, Scope::Solution, None)
                    && !locks::can_hold_lock(new, Scope::Solution, None));
            if lost_solution
                && self
                    .app
                    .locks
                    .release_if_unauthorized(room, Scope::Solution, &self.conn, new)
                    .await
                    .is_err()
            {
                ok = false;
            }
        }
        let lost_draft_kinds = drafts::allowed_kinds_mask(old) & !drafts::allowed_kinds_mask(new);
        if (retry_pending || lost_draft_kinds != 0)
            && self
                .app
                .drafts
                .release_unauthorized_writer(room, &self.conn, new)
                .await
                .is_err()
        {
            ok = false;
        }
        ok
    }

    fn schedule_resync_retry(&mut self) {
        let base = self
            .resync_retry
            .map(|(_, d)| (d * 2).min(Duration::from_secs(5)))
            .unwrap_or(Duration::from_secs(1));
        // Deterministic per-connection jitter (0..255 ms) prevents lockstep retries across tabs.
        let jitter = Duration::from_millis(u64::from(self.reg.id.as_bytes()[0]));
        self.resync_retry = Some((Instant::now() + base + jitter, base));
    }

    /// Rooms whose `regrant` was not answered in time: rights are assumed lost.
    pub(super) async fn expire_stale(&mut self) -> Flow {
        let now = Instant::now();
        let expired: Vec<Room> = self
            .rooms
            .iter()
            .filter(|(_, j)| j.stale_until.is_some_and(|t| t <= now))
            .map(|(r, _)| r.clone())
            .collect();
        for r in expired {
            info!(conn = %self.reg.id, uid = self.session.uid, room = %r, "regrant timed out: leaving room");
            if self.watched.remove(&r) {
                self.unwatch(&r);
            }
            self.leave(&r).await;
            let msg = ServerMsg::Unsubscribed {
                room: r.to_string(),
                reason: Some("forbidden"),
            };
            self.out.send(&msg, None)?;
        }
        Ok(())
    }
}
