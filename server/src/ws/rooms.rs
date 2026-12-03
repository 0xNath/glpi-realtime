//! Rooms: joining (with GLPI's grant), leaving, following from list pages, and the
//! events, regrants and resyncs the hub delivers for them.

use std::collections::HashSet;
use std::time::Duration;

use tokio::time::Instant;
use tracing::{info, warn};

use super::outbox::Flow;
use super::{Connection, Joined};
use crate::events::{self, Batch, Delivery};
use crate::locks::Scope;
use crate::presence;
use crate::protocol::{ErrorCode, Room, ServerMsg};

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
        let grant = match self.read_grant(&r).await {
            Ok(Some(g)) => g,
            Ok(None) => {
                info!(conn = %self.reg.id, uid = self.session.uid, room = %r, "subscription refused: no grant");
                return self.error(ErrorCode::Forbidden, "no grant for this room", id);
            }
            Err(e) => {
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
            },
        );
        self.app
            .hub
            .join(&r, self.reg.id, self.ev_tx.clone(), grant.clone());
        self.out.send(&ServerMsg::Subscribed { room }, id)?;
        self.app
            .presence
            .join(&r, self.reg.id, self.entry(since, None), self.out.sender())
            .await;
        // Who edits the fields, right away.
        for scope in Scope::ALL {
            if let Some(msg) = self.app.locks.state(&r, scope).await {
                self.out.send(&msg, None)?;
            }
        }
        // Shared drafts in progress (or left), for those who may follow them.
        for (kind, msg) in self.app.drafts.infos(&r).await {
            if kind.allows(&grant) {
                self.out.send(&msg, None)?;
            }
        }
        Ok(())
    }

    /// `sub` on a room already joined: re-reads the grant (after `regrant`, or to pick
    /// up new flags). Without a grant any more, the connection leaves the room.
    async fn resubscribe(&mut self, r: Room, room: String, id: Option<u32>) -> Flow {
        match self.read_grant(&r).await {
            Ok(Some(g)) => {
                if let Some(j) = self.rooms.get_mut(&r) {
                    j.grant = g.clone();
                    j.stale_until = None;
                }
                self.app.hub.update_grant(&r, self.reg.id, g);
                self.out.send(&ServerMsg::Subscribed { room }, id)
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
        if self.rooms.remove(r).is_some() {
            self.release(r).await;
        }
    }

    /// What this connection holds in a room it left: its membership, locks, presence
    /// and drafts.
    pub(super) async fn release(&self, r: &Room) {
        self.app.hub.leave(r, self.reg.id);
        self.app.locks.release_all(r, &self.conn).await;
        if !self.app.hub.has_room(r) {
            self.app.locks.forget(r);
        }
        self.app.presence.leave(r, self.reg.id).await;
        // After presence: our drafts are then seen as left, ready to be taken over.
        self.app.drafts.unwatch_all(r, self.reg.id);
        self.app.drafts.writer_left(r, &self.conn).await;
    }

    /// `watch`: presence of list rows, for items this session may read.
    pub(super) async fn watch(&mut self, rooms: &[String], id: Option<u32>) -> Flow {
        let mut wanted: Vec<Room> = vec![];
        for raw in rooms {
            if let Some(r) = self.parse_room(raw)
                && !wanted.contains(&r)
            {
                wanted.push(r);
            }
        }
        wanted.truncate(self.app.cfg.limits.max_watched_rooms);
        metrics::counter!("rt_watch_total").increment(1);
        let readable = match self.app.store.readable(&self.hash, &wanted).await {
            Ok(v) => v,
            Err(e) => {
                warn!(error = %e, "valkey error while reading grants");
                return self.unavailable(id);
            }
        };
        let next: HashSet<Room> = wanted
            .into_iter()
            .zip(readable)
            .filter_map(|(r, ok)| ok.then_some(r))
            .collect();
        for r in self.watched.difference(&next) {
            self.unwatch(r);
        }
        let added: Vec<Room> = next.difference(&self.watched).cloned().collect();
        self.watched = next;
        let mut list: Vec<String> = self.watched.iter().map(Room::to_string).collect();
        list.sort();
        self.out.send(&ServerMsg::Watching { rooms: list }, id)?;
        for r in added {
            self.app.hub.watch(&r, self.reg.id, self.ev_tx.clone());
            self.app
                .presence
                .watch(&r, self.reg.id, self.out.sender())
                .await;
        }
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
            Delivery::Room(room, batch) => self.deliver_batch(&room, &batch),
            Delivery::Text(text) => self.out.text(text),
            Delivery::DraftInfo(room, text, kind) => {
                // Only to members who could follow it.
                let ok = self.rooms.get(&room).is_some_and(|j| kind.allows(&j.grant));
                if ok {
                    self.out.text((*text).clone())
                } else {
                    Ok(())
                }
            }
            Delivery::Resync => self.resync().await,
        }
    }

    fn deliver_batch(&mut self, room: &Room, batch: &Batch) -> Flow {
        let Some(j) = self.rooms.get(room) else {
            return Ok(()); // left meanwhile
        };
        if j.stale_until.is_some() {
            return Ok(());
        }
        // A regrant for other sessions (their user's rights changed) does not concern us.
        if batch.regrant && (batch.sessions.is_empty() || batch.sessions.contains(&self.hash)) {
            return self.regrant(room);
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

    /// No more events for `room` until GLPI rewrote our grant and the browser subscribes
    /// again (or the deadline passes, see `expire_stale`).
    fn regrant(&mut self, room: &Room) -> Flow {
        let timeout = Duration::from_secs(self.app.cfg.events.regrant_timeout_secs);
        let Some(j) = self.rooms.get_mut(room) else {
            return Ok(());
        };
        j.stale_until = Some(Instant::now() + timeout);
        self.out.send(
            &ServerMsg::Regrant {
                room: room.to_string(),
            },
            None,
        )
    }

    /// Messages from GLPI may have been lost (Valkey pub/sub, see `events::Hub::resync`):
    /// the browser re-reads what it shows, and our grants are read again, so that a
    /// regrant published meanwhile is not missed (GLPI deleted the grant).
    async fn resync(&mut self) -> Flow {
        self.out.send(&ServerMsg::Resync {}, None)?;
        // Valkey lost the session with its grants (a restart without persistence): the
        // revocation closes the connection (4001) and GLPI issues a new token. A regrant
        // with the old one would only get the room refused.
        if !matches!(self.app.store.session(&self.hash).await, Ok(Some(_))) {
            return Ok(());
        }
        let rooms: Vec<Room> = self
            .rooms
            .iter()
            .filter(|(_, j)| j.stale_until.is_none())
            .map(|(r, _)| r.clone())
            .collect();
        for room in rooms {
            match self.read_grant(&room).await {
                Ok(Some(g)) => {
                    if let Some(j) = self.rooms.get_mut(&room) {
                        j.grant = g.clone();
                    }
                    self.app.hub.update_grant(&room, self.reg.id, g);
                }
                Ok(None) => self.regrant(&room)?,
                // Valkey unavailable: the grant is kept; the next resync reads it again.
                Err(_) => {}
            }
        }
        Ok(())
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
