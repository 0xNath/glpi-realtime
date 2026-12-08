//! Editing in a joined room: field locks, `compose`, and shared drafts (drafts/mod.rs). A
//! draft's content is never logged.

use std::collections::BTreeMap;

use crate::drafts::{self, DraftError, DraftRequester, Kind};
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
            // Editing the fields needs `update`; holding them for a solution needs `solve`;
            // holding them for a pending answer needs the right to add an answer AND a
            // technician-level right (prevents self-service requesters from locking fields).
            let right = match reason.as_deref() {
                Some("solution") => j.grant.has("solve"),
                Some("pending") => {
                    (j.grant.has("add_followup") || j.grant.has("add_task"))
                        && (j.grant.has("update")
                            || j.grant.has("solve")
                            || j.grant.has("add_task")
                            || j.grant.has("see_private_followup"))
                }
                Some(_) => false,
                None => j.grant.has(scope.right()),
            };
            j.stale_until.is_none() && right
        });
        if !allowed {
            return self.error(ErrorCode::Forbidden, "cannot edit this item", id);
        }
        if let Some(j) = self.rooms.get_mut(&r) {
            j.has_locked = true;
        }
        let mut me = self.holder();
        me.reason = reason;
        match self.app.locks.acquire(&r, scope, me, force).await {
            Ok(holder) => self.out.send(
                &ServerMsg::Lock {
                    room: r.to_string(),
                    scope,
                    holder,
                },
                id,
            ),
            Err(_) => self.unavailable(id),
        }
    }

    /// `unlock`: releases what this connection holds, if anything.
    pub(super) async fn unlock(&mut self, room: &str, scope: Scope, id: Option<u32>) -> Flow {
        let Some(r) = self.parse_room(room) else {
            return self.error(ErrorCode::BadRequest, "unknown room", id);
        };
        if !self.rooms.get(&r).is_some_and(|j| j.stale_until.is_none()) {
            return self.not_subscribed(id);
        }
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
        let Some(j) = self.rooms.get_mut(&r).filter(|j| j.stale_until.is_none()) else {
            return self.not_subscribed(id);
        };
        if j.composing != kind {
            j.composing.clone_from(&kind);
            let since = j.since;
            let mask = drafts::allowed_kinds_mask(&j.grant);
            let entry = self.entry(since, kind, Some(mask));
            self.app.presence.update(&r, self.reg.id, entry).await;
        }
        Ok(())
    }

    /// `draft`: the first one makes this connection the writer.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn draft_write(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        html: String,
        private: bool,
        meta: BTreeMap<String, String>,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        if !kind.allows(&grant) {
            return self.error(ErrorCode::Forbidden, "cannot share this answer", id);
        }
        match self
            .app
            .drafts
            .write(&r, kind, draft_id, self.holder(), html, private, meta)
            .await
        {
            Ok(()) => Ok(()),
            Err(DraftError::Locked(_) | DraftError::LockedImage) => {
                self.error(ErrorCode::Locked, "someone else writes it", id)
            }
            Err(DraftError::TooLarge) => self.error(ErrorCode::TooLarge, "draft too large", id),
            Err(DraftError::TooManyDrafts) => self.error(
                ErrorCode::TooManyDrafts,
                "too many active drafts in this room",
                id,
            ),
            Err(DraftError::InvalidMeta) => {
                self.error(ErrorCode::BadRequest, "invalid draft metadata", id)
            }
            Err(_) => self.unavailable(id),
        }
    }

    /// `draft_patch`: applies a UTF-8 prefix/suffix patch against `base_rev` of our active draft.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn draft_patch(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        base_rev: u64,
        prefix: usize,
        suffix: usize,
        insert: String,
        private: bool,
        meta: BTreeMap<String, String>,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        if !kind.allows(&grant) {
            return self.error(ErrorCode::Forbidden, "cannot share this answer", id);
        }
        match self
            .app
            .drafts
            .patch(
                &r,
                kind,
                draft_id,
                self.holder(),
                base_rev,
                prefix,
                suffix,
                &insert,
                private,
                meta,
            )
            .await
        {
            Ok(()) => Ok(()),
            Err(DraftError::Locked(_) | DraftError::LockedImage) => {
                self.error(ErrorCode::Locked, "someone else writes it", id)
            }
            Err(DraftError::TooLarge) => self.error(ErrorCode::TooLarge, "draft too large", id),
            Err(DraftError::StaleRev) => {
                self.error(ErrorCode::BadRequest, "stale draft revision", id)
            }
            Err(DraftError::InvalidPatch) => {
                self.error(ErrorCode::BadRequest, "invalid draft patch", id)
            }
            Err(DraftError::InvalidMeta) => {
                self.error(ErrorCode::BadRequest, "invalid draft metadata", id)
            }
            Err(_) => self.unavailable(id),
        }
    }

    /// `draft_end`: the writer sent or discarded its draft (or the same user discards an
    /// abandoned one).
    pub(super) async fn draft_end(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, _)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        self.app
            .drafts
            .end(&r, kind, draft_id, &self.conn, self.session.uid)
            .await;
        Ok(())
    }

    /// `draft_watch`: follow a draft read-only (its content now, then its changes), or
    /// stop following it.
    pub(super) async fn draft_watch(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        on: bool,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        if !on {
            self.app.drafts.unwatch(&r, kind, draft_id, self.reg.id);
            return Ok(());
        }
        if !kind.allows(&grant) {
            return self.error(ErrorCode::Forbidden, "cannot follow this draft", id);
        }
        // Register the watcher BEFORE reading Valkey so concurrent edits or `draft_end`
        // published while `get()` is in flight queue on `ev_tx` instead of slipping past.
        self.app.drafts.watch(
            &r,
            kind,
            draft_id,
            self.reg.id,
            self.ev_tx.clone(),
            grant,
            self.out.anon_view(),
        );
        match self.app.drafts.get(&r, kind, draft_id).await {
            Ok(Some(d)) => {
                let text = drafts::Drafts::encode_draft(
                    &r,
                    kind,
                    draft_id,
                    Some(&d),
                    self.out.is_anon_view(),
                );
                self.out.text(text)
            }
            Ok(None) => {
                self.app.drafts.unwatch(&r, kind, draft_id, self.reg.id);
                let text =
                    drafts::Drafts::encode_draft(&r, kind, draft_id, None, self.out.is_anon_view());
                self.out.text(text)
            }
            Err(_) => {
                self.app.drafts.unwatch(&r, kind, draft_id, self.reg.id);
                self.unavailable(id)
            }
        }
    }

    /// `draft_take`: become the writer of a draft whose writer is inactive/gone, open
    /// for handoff, or the same user.
    pub(super) async fn draft_take(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        match self
            .app
            .drafts
            .take(&r, kind, draft_id, self.holder(), &grant)
            .await
        {
            Ok(Some(d)) => self.out.send(
                &ServerMsg::Draft {
                    room: r.to_string(),
                    kind,
                    draft_id: draft_id.to_string(),
                    draft: Some(d.for_view(self.out.is_anon_view())),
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

    /// `draft_request`: ask the active writer for the hand.
    pub(super) async fn draft_request(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        let by = DraftRequester {
            id: self.session.uid,
            name: self.session.name.clone(),
            conn: self.conn.clone(),
            anon: self.session.anon.clone(),
        };
        match self
            .app
            .drafts
            .request(&r, kind, draft_id, by, &grant)
            .await
        {
            Ok(()) => Ok(()),
            Err(DraftError::Forbidden) => {
                self.error(ErrorCode::Forbidden, "cannot follow this draft", id)
            }
            Err(DraftError::NotFound) => self.error(ErrorCode::Forbidden, "no draft", id),
            Err(_) => self.unavailable(id),
        }
    }

    /// `draft_handoff`: voluntarily transfer ownership to `to_conn`, or open handoff.
    pub(super) async fn draft_handoff(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        to_conn: Option<String>,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        match self
            .app
            .drafts
            .handoff(&r, kind, draft_id, &self.conn, to_conn.as_deref(), &grant)
            .await
        {
            Ok(()) => Ok(()),
            Err(DraftError::Forbidden) => {
                self.error(ErrorCode::Forbidden, "cannot hand off this draft", id)
            }
            Err(DraftError::NotFound) => self.error(ErrorCode::Forbidden, "no draft", id),
            Err(DraftError::Locked(_) | DraftError::LockedImage) => {
                self.error(ErrorCode::Locked, "someone else writes it", id)
            }
            Err(DraftError::InvalidTarget) => {
                self.error(ErrorCode::BadRequest, "unknown target connection", id)
            }
            Err(DraftError::StaleRev) => {
                self.error(ErrorCode::BadRequest, "stale draft revision", id)
            }
            Err(_) => self.unavailable(id),
        }
    }

    /// `draft_image_put`: store a pasted image (PNG/JPEG/GIF/WebP, max 256 KiB decoded)
    /// attached to a shared draft.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn draft_image_put(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        image_id: String,
        mime: String,
        data: String,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        match self
            .app
            .drafts
            .put_image(
                &r, kind, draft_id, &image_id, &mime, &data, &self.conn, &grant,
            )
            .await
        {
            Ok(()) => self.out.send(
                &ServerMsg::DraftImageOk {
                    room: r.to_string(),
                    kind,
                    draft_id: draft_id.to_string(),
                    image_id,
                },
                id,
            ),
            Err(DraftError::Forbidden) => {
                self.error(ErrorCode::Forbidden, "cannot share this answer", id)
            }
            Err(DraftError::LockedImage) => {
                self.error(ErrorCode::Locked, "someone else writes it", id)
            }
            Err(DraftError::TooLarge) => self.error(ErrorCode::TooLarge, "image too large", id),
            Err(DraftError::TooManyImages) => {
                self.error(ErrorCode::TooLarge, "too many images in draft", id)
            }
            Err(DraftError::TooManyDrafts) => self.error(
                ErrorCode::TooManyDrafts,
                "too many active drafts in this room",
                id,
            ),
            Err(DraftError::InvalidImage) => self.error(ErrorCode::BadRequest, "invalid image", id),
            Err(_) => self.unavailable(id),
        }
    }

    /// `draft_image_get`: fetch a pasted image belonging to a shared draft.
    pub(super) async fn draft_image_get(
        &mut self,
        room: &str,
        kind: Kind,
        draft_id: Option<String>,
        image_id: String,
        id: Option<u32>,
    ) -> Flow {
        let Some(draft_id) = drafts::normalize_draft_id(draft_id.as_deref()) else {
            return self.error(ErrorCode::BadRequest, "invalid draft_id", id);
        };
        let Some((r, grant)) = self.usable(room) else {
            return self.not_subscribed(id);
        };
        match self
            .app
            .drafts
            .get_image(&r, kind, draft_id, &image_id, &grant)
            .await
        {
            Ok(img) => self.out.send(
                &ServerMsg::DraftImage {
                    room: r.to_string(),
                    kind,
                    draft_id: draft_id.to_string(),
                    image_id,
                    mime: img.as_ref().map(|i| i.mime.clone()),
                    data: img.map(|i| i.data),
                },
                id,
            ),
            Err(DraftError::Forbidden) => {
                self.error(ErrorCode::Forbidden, "cannot follow this draft", id)
            }
            Err(DraftError::InvalidImage) => {
                self.error(ErrorCode::BadRequest, "invalid image_id", id)
            }
            Err(_) => self.unavailable(id),
        }
    }

    fn not_subscribed(&self, id: Option<u32>) -> Flow {
        self.error(ErrorCode::Forbidden, "not subscribed", id)
    }
}
