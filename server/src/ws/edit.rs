//! Editing in a joined room: field locks, `compose`, and shared drafts (drafts.rs). A
//! draft's content is never logged.

use crate::drafts::{DraftError, Kind};
use crate::locks::{self, Scope};
use crate::presence;
use crate::protocol::{ErrorCode, Room, ServerMsg};

use super::Connection;
use super::outbox::Flow;

impl Connection {
    /// `lock`: only on a joined room, with the right GLPI granted for it, and not while
    /// a regrant is pending.
    pub(super) async fn lock(
        &mut self,
        room: &str,
        scope: Scope,
        force: bool,
        reason: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        if reason
            .as_deref()
            .is_some_and(|r| scope != Scope::Fields || !locks::REASONS.contains(&r))
        {
            return self.error(ErrorCode::BadRequest, "unknown reason", id);
        }
        let Some(r) = self.parse_room(room) else {
            return self.error(ErrorCode::BadRequest, "unknown room", id);
        };
        let allowed = self.rooms.get(&r).is_some_and(|j| {
            // Editing the fields needs `update`; holding them for an answer that
            // changes the status needs the right to add that answer.
            let right = match reason.as_deref() {
                Some("solution") => j.grant.has("solve"),
                Some(_) => j.grant.has("add_followup") || j.grant.has("add_task"),
                None => j.grant.has(scope.right()),
            };
            j.stale_until.is_none() && right
        });
        if !allowed {
            return self.error(ErrorCode::Forbidden, "cannot edit this item", id);
        }
        let mut me = self.holder();
        me.reason = reason;
        if self.app.locks.acquire(&r, scope, me, force).await.is_err() {
            return self.unavailable(id);
        }
        self.send_lock_state(&r, scope, id).await
    }

    /// `unlock`: releases what this connection holds, if anything.
    pub(super) async fn unlock(&mut self, room: &str, scope: Scope, id: Option<u32>) -> Flow {
        let Some(r) = self.parse_room(room) else {
            return self.error(ErrorCode::BadRequest, "unknown room", id);
        };
        self.app.locks.release(&r, scope, &self.conn).await;
        self.send_lock_state(&r, scope, id).await
    }

    async fn send_lock_state(&self, r: &Room, scope: Scope, id: Option<u32>) -> Flow {
        match self.app.locks.state(r, scope).await {
            Some(msg) => self.out.send(&msg, id),
            None => self.unavailable(id),
        }
    }

    /// `compose`: what this tab writes in the room's timeline, in its presence entry.
    pub(super) async fn compose(
        &mut self,
        room: &str,
        kind: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        if kind
            .as_deref()
            .is_some_and(|k| !presence::COMPOSE_KINDS.contains(&k))
        {
            return self.error(ErrorCode::BadRequest, "unknown kind", id);
        }
        let Some(r) = self.parse_room(room) else {
            return self.error(ErrorCode::BadRequest, "unknown room", id);
        };
        let Some(j) = self.rooms.get_mut(&r) else {
            return self.not_subscribed(id);
        };
        if j.composing != kind {
            j.composing.clone_from(&kind);
            let since = j.since;
            let entry = self.entry(since, kind);
            self.app.presence.update(&r, self.reg.id, entry).await;
        }
        Ok(())
    }

    /// `draft`: the first one makes this connection the writer.
    pub(super) async fn draft_write(
        &mut self,
        room: &str,
        kind: Kind,
        html: String,
        private: bool,
        id: Option<u32>,
    ) -> Flow {
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        if !grant.has(kind.right()) {
            return self.error(ErrorCode::Forbidden, "cannot write this answer", id);
        }
        match self
            .app
            .drafts
            .write(&r, kind, self.holder(), html, private)
            .await
        {
            Ok(()) => Ok(()),
            Err(DraftError::Locked(_)) => {
                self.error(ErrorCode::Locked, "someone else writes it", id)
            }
            Err(DraftError::TooLarge) => self.error(ErrorCode::TooLarge, "draft too large", id),
            Err(DraftError::Unavailable) => self.unavailable(id),
        }
    }

    /// `draft_end`: the writer sent or discarded its draft.
    pub(super) async fn draft_end(&mut self, room: &str, kind: Kind, id: Option<u32>) -> Flow {
        let Some((r, _)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        self.app.drafts.end(&r, kind, &self.conn).await;
        Ok(())
    }

    /// `draft_watch`: follow a draft read-only (its content now, then its changes), or
    /// stop following it.
    pub(super) async fn draft_watch(
        &mut self,
        room: &str,
        kind: Kind,
        on: bool,
        id: Option<u32>,
    ) -> Flow {
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        if !on {
            self.app.drafts.unwatch(&r, kind, self.reg.id);
            return Ok(());
        }
        match self.app.drafts.content(&r, kind, &grant).await {
            Some(text) if grant.has(kind.right()) => {
                self.app
                    .drafts
                    .watch(&r, kind, self.reg.id, self.ev_tx.clone(), grant);
                self.out.text(text)
            }
            _ => self.error(ErrorCode::Forbidden, "cannot follow this draft", id),
        }
    }

    /// `draft_take`: become the writer of a draft whose writer is inactive or gone.
    pub(super) async fn draft_take(&mut self, room: &str, kind: Kind, id: Option<u32>) -> Flow {
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        match self.app.drafts.take(&r, kind, self.holder(), &grant).await {
            Ok(Some(d)) => self.out.send(
                &ServerMsg::Draft {
                    room: r.to_string(),
                    kind,
                    draft: Some(d),
                },
                id,
            ),
            Ok(None) => self.error(ErrorCode::Forbidden, "no draft to take", id),
            Err(DraftError::Locked(_)) => {
                self.error(ErrorCode::Locked, "the writer is still there", id)
            }
            Err(_) => self.unavailable(id),
        }
    }

    fn not_subscribed(&self, id: Option<u32>) -> Flow {
        self.error(ErrorCode::Forbidden, "not subscribed", id)
    }
}
