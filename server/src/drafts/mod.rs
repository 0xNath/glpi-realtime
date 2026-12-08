//! Shared answer drafts (step 5, v2).
//!
//! Multiple shared drafts per item, keyed by `(kind, draft_id)` (with `draft_id`
//! defaulting to `"default"`), up to [`MAX_DRAFTS_PER_ROOM`] active drafts per room.
//! Its writer pushes the editor's HTML as they type; members who joined (`draft_watch`)
//! see it live, read-only, and may request the hand (`draft_request`) or take over when
//! the writer is inactive, gone, open for handoff, or the same user. This is the only
//! content that travels on the WebSocket: only to members with GLPI's right to add that
//! kind of answer and to see private ones, never logged. Whether a draft is private is
//! only known when it is sent (the box is often ticked after the text is typed, and what
//! was pushed cannot be taken back): every draft is treated as private.
//!
//! - Valkey key `rt:d:{room}:{kind}:{draft_id}`: JSON [`Draft`], kept `ttl` after the
//!   last change so that a draft left by a closed tab can be taken over. Written
//!   atomically (Lua): only its writer updates it.
//! - Valkey hash `rt:dl:{room}`: maps `"{kind}:{draft_id}" -> "1"` with field TTL
//!   `HEXPIRE` = `ttl`, cleaned up with `HDEL` on `draft_end`.
//! - Channel `rt:dc`: cross-instance notifications for draft changes, hand requests, and
//!   targeted handoffs.

mod images;
mod lua;

pub use images::{
    B64Error, DraftImage, MAX_IMAGE_B64_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_FRAME_BYTES,
    MAX_IMAGES_PER_DRAFT, decode_base64_bounded, valid_image_id, valid_image_magic,
    valid_image_mime,
};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::ws::Utf8Bytes;
use fred::prelude::*;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, mpsc, watch};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::avatar::Anon;
use crate::config::Config;
use crate::events::{Delivery, Hub};
use crate::locks::Holder;
use crate::presence::{Entry, now};
use crate::protocol::{self, Room, ServerMsg};
use crate::store::{Grant, Listener, ListenerOpen, Received, Store};

use lua::{END, WRITE};

/// Largest draft accepted (HTML, after the client removed pasted images).
pub const MAX_HTML: usize = 48 * 1024;

/// Default draft identifier when omitted by a client (v1 compatibility).
pub const DEFAULT_DRAFT_ID: &str = "default";

/// Maximum length of a `draft_id`.
pub const MAX_DRAFT_ID: usize = 32;

/// Maximum active shared drafts per room.
pub const MAX_DRAFTS_PER_ROOM: usize = 8;

/// Limits on `Draft::meta`.
pub const MAX_META_KEYS: usize = 16;
pub const MAX_META_KEY_BYTES: usize = 64;
pub const MAX_META_VAL_BYTES: usize = 256;

/// `draft_id`: 1..=32 ASCII `[A-Za-z0-9_-]`.
pub fn valid_draft_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_DRAFT_ID
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Resolves an optional `draft_id` to `"default"` or validates it.
pub fn normalize_draft_id(raw: Option<&str>) -> Option<&str> {
    match raw {
        None => Some(DEFAULT_DRAFT_ID),
        Some(s) if valid_draft_id(s) => Some(s),
        Some(_) => None,
    }
}

/// Validates `Draft::meta`: at most 16 entries, non-empty keys <= 64 bytes, values <= 256 bytes.
pub fn valid_meta(meta: &BTreeMap<String, String>) -> bool {
    meta.len() <= MAX_META_KEYS
        && meta.iter().all(|(k, v)| {
            !k.is_empty() && k.len() <= MAX_META_KEY_BYTES && v.len() <= MAX_META_VAL_BYTES
        })
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Followup,
    Task,
    Solution,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::Followup, Kind::Task, Kind::Solution];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Followup => "followup",
            Kind::Task => "task",
            Kind::Solution => "solution",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "followup" => Some(Kind::Followup),
            "task" => Some(Kind::Task),
            "solution" => Some(Kind::Solution),
            _ => None,
        }
    }

    /// Grant flag needed to answer this way (with `private_right`, to share the draft).
    fn right(self) -> &'static str {
        match self {
            Kind::Followup => "add_followup",
            Kind::Task => "add_task",
            Kind::Solution => "solve",
        }
    }

    /// Grant flag needed to see the private answers of this kind.
    fn private_right(self) -> Option<&'static str> {
        match self {
            Kind::Followup => Some("see_private_followup"),
            Kind::Task => Some("see_private_task"),
            Kind::Solution => None,
        }
    }

    /// May this session share, follow or take over a draft of this kind? Its answer may
    /// become private until it is sent: only those who would see it then.
    pub fn allows(self, grant: &Grant) -> bool {
        grant.has(self.right()) && self.private_right().is_none_or(|r| grant.has(r))
    }

    pub fn bit(self) -> u8 {
        match self {
            Kind::Followup => 1 << 0,
            Kind::Task => 1 << 1,
            Kind::Solution => 1 << 2,
        }
    }

    pub fn in_mask(self, mask: u8) -> bool {
        (mask & self.bit()) != 0
    }
}

/// Bitmask of draft kinds permitted by `grant` (stored in Valkey presence for cross-instance handoff checks).
pub fn allowed_kinds_mask(grant: &Grant) -> u8 {
    let mut mask = 0u8;
    for k in Kind::ALL {
        if k.allows(grant) {
            mask |= k.bit();
        }
    }
    mask
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Draft {
    pub writer: Holder,
    pub html: String,
    pub private: bool,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub meta: BTreeMap<String, String>,
    /// Unix seconds.
    pub updated: u64,
    #[serde(default)]
    pub rev: u64,
    #[serde(default)]
    pub handoff_open: bool,
}

impl Draft {
    /// Returns a view of this draft with `writer.anon` stripped (and applied when `anon_view` is true).
    pub fn for_view(&self, anon_view: bool) -> Self {
        let mut out = self.clone();
        out.writer = out.writer.for_view(anon_view);
        out
    }
}

/// Who asked the active writer of a draft for the hand.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DraftRequester {
    pub id: u64,
    pub name: String,
    pub conn: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon: Option<Anon>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum BusMsg {
    Changed {
        room: String,
        kind: Kind,
        draft_id: String,
        from: String,
        #[serde(default)]
        info_only: bool,
    },
    Request {
        room: String,
        kind: Kind,
        draft_id: String,
        to_conn: String,
        by: DraftRequester,
        from: String,
    },
    DeliverDraft {
        room: String,
        kind: Kind,
        draft_id: String,
        to_conn: String,
        from: String,
    },
}

struct Watcher {
    tx: mpsc::Sender<Delivery>,
    grant: Grant,
    anon_view: Arc<AtomicBool>,
}

type DraftSlot = (Kind, String);
type RoomWatchers = HashMap<DraftSlot, HashMap<Uuid, Watcher>>;
type DirtySlots = HashMap<(Room, Kind, String), bool>;
type PendingDeliveries = HashMap<(Room, Kind, String), Uuid>;

/// Upper bound on coalesced dirty slots/deliveries before collapsing into a full room gap resync.
const MAX_PENDING_DIRTY_SLOTS: usize = 16_384;
const MAX_PENDING_DELIVERIES: usize = 4_096;

pub struct Drafts {
    store: Store,
    hub: Arc<Hub>,
    instance: String,
    ttl_secs: u64,
    /// Room-indexed local draft watchers (`room -> (kind, draft_id) -> conn_id -> Watcher`).
    watchers: Mutex<HashMap<Room, RoomWatchers>>,
    /// Local connections that have written, taken, or received a targeted handoff of a draft
    /// in each room; lets pure readers skip Valkey `writer_left` scans on tab switch / leave.
    local_writers: Mutex<HashMap<Room, HashSet<String>>>,
    /// Last-announced active draft slots per local room so `Received::Gap` clears banners for
    /// drafts that ended during a pub/sub gap even when nobody was actively watching them.
    known_slots: Mutex<HashMap<Room, HashSet<DraftSlot>>>,
}

/// Applies an incremental UTF-8 prefix/suffix patch to `old`, enforcing UTF-8 character
/// boundaries and [`MAX_HTML`] before allocating.
pub fn apply_utf8_patch(
    old: &str,
    prefix: usize,
    suffix: usize,
    insert: &str,
) -> Result<String, DraftError> {
    if prefix > old.len() || suffix > old.len() || prefix.saturating_add(suffix) > old.len() {
        return Err(DraftError::InvalidPatch);
    }
    let suffix_start = old.len() - suffix;
    if !old.is_char_boundary(prefix) || !old.is_char_boundary(suffix_start) {
        return Err(DraftError::InvalidPatch);
    }
    let new_len = prefix.saturating_add(insert.len()).saturating_add(suffix);
    if new_len > MAX_HTML {
        return Err(DraftError::TooLarge);
    }
    let mut out = String::with_capacity(new_len);
    out.push_str(&old[..prefix]);
    out.push_str(insert);
    out.push_str(&old[suffix_start..]);
    Ok(out)
}

#[derive(Debug, PartialEq, Eq)]
pub enum DraftError {
    /// Someone else writes it.
    Locked(Box<Draft>),
    /// Someone else writes the draft (image upload rejected).
    LockedImage,
    TooLarge,
    TooManyDrafts,
    TooManyImages,
    InvalidMeta,
    InvalidPatch,
    StaleRev,
    InvalidImage,
    InvalidTarget,
    Forbidden,
    NotFound,
    Unavailable,
}

impl Drafts {
    pub fn new(store: Store, hub: Arc<Hub>, ttl_secs: u64) -> Arc<Self> {
        Arc::new(Self {
            store,
            hub,
            instance: Uuid::new_v4().to_string(),
            ttl_secs: ttl_secs.max(60),
            watchers: Mutex::default(),
            local_writers: Mutex::default(),
            known_slots: Mutex::default(),
        })
    }

    /// Forgets tracked active-slot metadata for a room that no longer has any local members.
    pub fn forget_room(&self, room: &Room) {
        self.known_slots
            .lock()
            .expect("drafts poisoned")
            .remove(room);
    }

    fn note_known_slot(&self, room: &Room, kind: Kind, draft_id: &str, active: bool) {
        let mut known = self.known_slots.lock().expect("drafts poisoned");
        let slot = (kind, draft_id.to_string());
        if active && self.hub.has_room(room) {
            known.entry(room.clone()).or_default().insert(slot);
        } else if let Some(slots) = known.get_mut(room) {
            slots.remove(&slot);
            if slots.is_empty() {
                known.remove(room);
            }
        }
    }

    fn mark_writer(&self, room: &Room, conn: &str) -> bool {
        self.local_writers
            .lock()
            .expect("drafts poisoned")
            .entry(room.clone())
            .or_default()
            .insert(conn.to_string())
    }

    fn is_local_writer(&self, room: &Room, conn: &str) -> bool {
        self.local_writers
            .lock()
            .expect("drafts poisoned")
            .get(room)
            .is_some_and(|s| s.contains(conn))
    }

    fn take_local_writer(&self, room: &Room, conn: &str) -> bool {
        let mut map = self.local_writers.lock().expect("drafts poisoned");
        let Some(set) = map.get_mut(room) else {
            return false;
        };
        let was = set.remove(conn);
        if set.is_empty() {
            map.remove(room);
        }
        was
    }

    fn key(&self, room: &Room, kind: Kind, draft_id: &str) -> String {
        format!(
            "{}d:{room}:{}:{draft_id}",
            self.store.prefix(),
            kind.as_str()
        )
    }

    fn index_key(&self, room: &Room) -> String {
        format!("{}dl:{room}", self.store.prefix())
    }

    fn index_field(kind: Kind, draft_id: &str) -> String {
        format!("{}:{draft_id}", kind.as_str())
    }

    fn parse_index_field(field: &str) -> Option<(Kind, String)> {
        let (k, id) = field.split_once(':')?;
        let kind = Kind::parse(k)?;
        valid_draft_id(id).then(|| (kind, id.to_string()))
    }

    fn channel(&self) -> String {
        format!("{}dc", self.store.prefix())
    }

    pub async fn get(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
    ) -> Result<Option<Draft>, DraftError> {
        let raw: Option<String> = self
            .store
            .with("draft", |c| async move {
                c.get(self.key(room, kind, draft_id)).await
            })
            .await
            .map_err(|_| DraftError::Unavailable)?;
        Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
    }

    /// Active `(kind, draft_id)` entries recorded in the room index hash.
    async fn list_keys(&self, room: &Room) -> Result<Vec<(Kind, String)>, DraftError> {
        let raw: HashMap<String, String> = self
            .store
            .with(
                "draft",
                |c| async move { c.hgetall(self.index_key(room)).await },
            )
            .await
            .map_err(|_| DraftError::Unavailable)?;
        let mut keys: Vec<(Kind, String)> = raw
            .keys()
            .filter_map(|f| Self::parse_index_field(f))
            .collect();
        keys.sort_by(|a, b| a.0.as_str().cmp(b.0.as_str()).then_with(|| a.1.cmp(&b.1)));
        Ok(keys)
    }

    /// The writer's new content. The first write makes the caller the writer.
    #[allow(clippy::too_many_arguments)]
    pub async fn write(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        writer: Holder,
        html: String,
        private: bool,
        meta: BTreeMap<String, String>,
    ) -> Result<(), DraftError> {
        if html.len() > MAX_HTML {
            return Err(DraftError::TooLarge);
        }
        if !valid_meta(&meta) {
            return Err(DraftError::InvalidMeta);
        }
        let expected_conn = writer.conn.clone();
        let draft = Draft {
            writer,
            html,
            private,
            meta,
            updated: now(),
            rev: 0,
            handoff_open: false,
        };
        match self
            .store_draft(room, kind, draft_id, &draft, &expected_conn, "write", None)
            .await
        {
            Ok(stored) => {
                self.mark_writer(room, &expected_conn);
                metrics::counter!("rt_drafts_total", "op" => "write").increment(1);
                self.changed_with(room, kind, draft_id, Some(Some(stored)))
                    .await;
                Ok(())
            }
            Err(e @ (DraftError::Locked(_) | DraftError::LockedImage)) => {
                metrics::counter!("rt_drafts_total", "op" => "locked").increment(1);
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    /// Applies an incremental UTF-8 patch against `base_rev` of an active draft owned by `writer`.
    #[allow(clippy::too_many_arguments)]
    pub async fn patch(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        writer: Holder,
        base_rev: u64,
        prefix: usize,
        suffix: usize,
        insert: &str,
        private: bool,
        meta: BTreeMap<String, String>,
    ) -> Result<(), DraftError> {
        if !valid_meta(&meta) {
            return Err(DraftError::InvalidMeta);
        }
        if insert.len() > MAX_HTML {
            return Err(DraftError::TooLarge);
        }
        let Some(cur) = self.get(room, kind, draft_id).await? else {
            return Err(DraftError::StaleRev);
        };
        if cur.writer.conn != writer.conn {
            metrics::counter!("rt_drafts_total", "op" => "locked").increment(1);
            return Err(DraftError::Locked(Box::new(cur)));
        }
        if cur.rev != base_rev {
            return Err(DraftError::StaleRev);
        }
        let html = apply_utf8_patch(&cur.html, prefix, suffix, insert)?;
        let expected_conn = writer.conn.clone();
        let draft = Draft {
            writer,
            html,
            private,
            meta,
            updated: now(),
            rev: 0,
            handoff_open: false,
        };
        match self
            .store_draft(
                room,
                kind,
                draft_id,
                &draft,
                &expected_conn,
                "owner",
                Some(base_rev),
            )
            .await
        {
            Ok(stored) => {
                self.mark_writer(room, &expected_conn);
                metrics::counter!("rt_drafts_total", "op" => "patch").increment(1);
                self.changed_with(room, kind, draft_id, Some(Some(stored)))
                    .await;
                Ok(())
            }
            Err(e @ (DraftError::Locked(_) | DraftError::LockedImage)) => {
                metrics::counter!("rt_drafts_total", "op" => "locked").increment(1);
                Err(e)
            }
            Err(e) => Err(e),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn store_draft(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        draft: &Draft,
        expected_conn: &str,
        mode: &str,
        expected_rev: Option<u64>,
    ) -> Result<Draft, DraftError> {
        let json = serde_json::to_string(draft).expect("draft serializes");
        let keys = vec![
            self.key(room, kind, draft_id),
            self.index_key(room),
            self.image_index_key(room, kind, draft_id),
        ];
        let args = vec![
            expected_conn.to_string(),
            json,
            mode.to_string(),
            self.ttl_secs.to_string(),
            Self::index_field(kind, draft_id),
            MAX_DRAFTS_PER_ROOM.to_string(),
            expected_rev.map_or_else(String::new, |r| r.to_string()),
            self.image_key_prefix(room, kind, draft_id),
        ];
        let res: Vec<String> = self
            .store
            .with("draft", |c| async move { c.eval(WRITE, keys, args).await })
            .await
            .map_err(|e| {
                warn!(error = %e, %room, "drafts: write failed");
                DraftError::Unavailable
            })?;
        match res.first().map(String::as_str) {
            Some("ok") => {
                let raw = res.get(1).ok_or(DraftError::Unavailable)?;
                serde_json::from_str(raw).map_err(|_| DraftError::Unavailable)
            }
            Some("locked") => {
                let raw = res.get(1).ok_or(DraftError::Unavailable)?;
                let cur: Draft = serde_json::from_str(raw).map_err(|_| DraftError::Unavailable)?;
                Err(DraftError::Locked(Box::new(cur)))
            }
            Some("locked_slot") => Err(DraftError::LockedImage),
            Some("too_many_drafts") => Err(DraftError::TooManyDrafts),
            Some("not_found") => Err(DraftError::NotFound),
            Some("stale") => Err(DraftError::StaleRev),
            _ => Err(DraftError::Unavailable),
        }
    }

    /// Sent or discarded by its writer, or by the same user when their previous tab is away.
    pub async fn end(&self, room: &Room, kind: Kind, draft_id: &str, conn: &str, uid: u64) {
        let Ok(Some(d)) = self.get(room, kind, draft_id).await else {
            return;
        };
        let allowed = d.writer.conn == conn
            || (d.writer.id == uid
                && (d.handoff_open || self.writer_away(room, &d.writer.conn).await));
        if !allowed {
            return;
        }
        let keys = vec![
            self.key(room, kind, draft_id),
            self.index_key(room),
            self.image_index_key(room, kind, draft_id),
        ];
        let args = vec![
            d.writer.conn,
            Self::index_field(kind, draft_id),
            self.image_key_prefix(room, kind, draft_id),
        ];
        let res: Result<i64, _> = self
            .store
            .with("draft", |c| async move { c.eval(END, keys, args).await })
            .await;
        match res {
            Ok(1) => self.changed_with(room, kind, draft_id, Some(None)).await,
            Ok(_) => {}
            Err(e) => warn!(error = %e, %room, "drafts: end failed"),
        }
    }

    /// Takes over a draft whose writer is inactive/gone, open for handoff, or the same user.
    /// Returns it, now ours. Uses CAS on `d.rev` so concurrent writer edits are never clobbered.
    pub async fn take(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        me: Holder,
        grant: &Grant,
    ) -> Result<Option<Draft>, DraftError> {
        if !kind.allows(grant) {
            return Ok(None);
        }
        let mut retried = false;
        loop {
            let Some(mut d) = self.get(room, kind, draft_id).await? else {
                return Ok(None);
            };
            let prev_conn = d.writer.conn.clone();
            let expected_rev = d.rev;
            let can_take = d.writer.conn == me.conn
                || d.writer.id == me.id
                || d.handoff_open
                || self.writer_away(room, &d.writer.conn).await;
            if !can_take {
                return Err(DraftError::Locked(Box::new(d)));
            }
            d.writer = me.clone();
            d.handoff_open = false;
            d.updated = now();
            match self
                .store_draft(
                    room,
                    kind,
                    draft_id,
                    &d,
                    &prev_conn,
                    "owner",
                    Some(expected_rev),
                )
                .await
            {
                Ok(stored) => {
                    self.mark_writer(room, &me.conn);
                    if let Ok(taker_uuid) = Uuid::parse_str(&me.conn) {
                        self.unwatch(room, kind, draft_id, taker_uuid);
                    }
                    metrics::counter!("rt_drafts_total", "op" => "take").increment(1);
                    self.changed_with(room, kind, draft_id, Some(Some(stored.clone())))
                        .await;
                    return Ok(Some(stored));
                }
                Err(DraftError::NotFound) => return Ok(None),
                Err(DraftError::StaleRev) if !retried => {
                    retried = true;
                }
                Err(DraftError::StaleRev) => {
                    let cur = self.get(room, kind, draft_id).await?;
                    return match cur {
                        Some(d) => Err(DraftError::Locked(Box::new(d))),
                        None => Ok(None),
                    };
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Allowed member asks the active writer for the hand.
    pub async fn request(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        by: DraftRequester,
        grant: &Grant,
    ) -> Result<(), DraftError> {
        if !kind.allows(grant) {
            return Err(DraftError::Forbidden);
        }
        let Some(d) = self.get(room, kind, draft_id).await? else {
            return Err(DraftError::NotFound);
        };
        if d.writer.conn == by.conn {
            return Ok(());
        }
        let msg = Utf8Bytes::from(protocol::encode(
            &ServerMsg::DraftRequest {
                room: room.to_string(),
                kind,
                draft_id: draft_id.to_string(),
                by: by.clone(),
            },
            None,
        ));
        let delivered = Uuid::parse_str(&d.writer.conn).ok().is_some_and(|u| {
            self.hub.send_to_room_conn(
                room,
                u,
                Delivery::DraftFrame(room.clone(), msg.clone(), kind),
            )
        });
        if !delivered {
            self.publish(&BusMsg::Request {
                room: room.to_string(),
                kind,
                draft_id: draft_id.to_string(),
                to_conn: d.writer.conn,
                by,
                from: self.instance.clone(),
            })
            .await;
        }
        Ok(())
    }

    /// Current writer voluntarily hands off to a specific allowed member, or opens the
    /// draft so anyone allowed can take over immediately.
    pub async fn handoff(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        caller_conn: &str,
        to_conn: Option<&str>,
        grant: &Grant,
    ) -> Result<(), DraftError> {
        if !kind.allows(grant) {
            return Err(DraftError::Forbidden);
        }
        let mut retried = false;
        loop {
            let Some(mut d) = self.get(room, kind, draft_id).await? else {
                return Err(DraftError::NotFound);
            };
            if d.writer.conn != caller_conn {
                return Err(DraftError::Locked(Box::new(d)));
            }
            let expected_rev = d.rev;
            match to_conn {
                None => {
                    d.handoff_open = true;
                    d.updated = now();
                    let stored = match self
                        .store_draft(
                            room,
                            kind,
                            draft_id,
                            &d,
                            caller_conn,
                            "owner",
                            Some(expected_rev),
                        )
                        .await
                    {
                        Ok(s) => s,
                        Err(DraftError::StaleRev) if !retried => {
                            retried = true;
                            continue;
                        }
                        Err(DraftError::StaleRev) => {
                            let cur = self.get(room, kind, draft_id).await?;
                            return match cur {
                                None => Err(DraftError::NotFound),
                                Some(cur) if cur.writer.conn != caller_conn => {
                                    Err(DraftError::Locked(Box::new(cur)))
                                }
                                Some(_) => Err(DraftError::StaleRev),
                            };
                        }
                        Err(e) => return Err(e),
                    };
                    metrics::counter!("rt_drafts_total", "op" => "handoff").increment(1);
                    self.changed_with(room, kind, draft_id, Some(Some(stored)))
                        .await;
                    return Ok(());
                }
                Some(target_conn) => {
                    let target_uuid =
                        Uuid::parse_str(target_conn).map_err(|_| DraftError::InvalidTarget)?;
                    if target_conn == caller_conn {
                        return Ok(());
                    }
                    let local_member = self.hub.has_room_member(room, target_uuid);
                    if local_member {
                        let Some(target_grant) = self.hub.room_member_grant(room, target_uuid)
                        else {
                            return Err(DraftError::Forbidden);
                        };
                        if !kind.allows(&target_grant) {
                            return Err(DraftError::Forbidden);
                        }
                    }
                    let entries = self
                        .store
                        .presence_list(room)
                        .await
                        .map_err(|_| DraftError::Unavailable)?;
                    let entry: Entry = entries
                        .get(target_conn)
                        .and_then(|raw| serde_json::from_str(raw).ok())
                        .ok_or(DraftError::InvalidTarget)?;
                    if !local_member && !entry.draft_kinds.is_some_and(|m| kind.in_mask(m)) {
                        return Err(DraftError::Forbidden);
                    }
                    // Re-verify local target grant after `presence_list().await` in case a regrant arrived.
                    if local_member
                        && !self
                            .hub
                            .room_member_grant(room, target_uuid)
                            .is_some_and(|g| kind.allows(&g))
                    {
                        return Err(DraftError::Forbidden);
                    }
                    d.writer = Holder {
                        conn: target_conn.to_string(),
                        id: entry.uid,
                        name: entry.name,
                        since: now(),
                        avatar: entry.avatar,
                        reason: None,
                        anon: entry.anon,
                    };
                    d.handoff_open = false;
                    d.updated = now();
                    let stored = match self
                        .store_draft(
                            room,
                            kind,
                            draft_id,
                            &d,
                            caller_conn,
                            "owner",
                            Some(expected_rev),
                        )
                        .await
                    {
                        Ok(s) => s,
                        Err(DraftError::StaleRev) if !retried => {
                            retried = true;
                            continue;
                        }
                        Err(DraftError::StaleRev) => {
                            let cur = self.get(room, kind, draft_id).await?;
                            return match cur {
                                None => Err(DraftError::NotFound),
                                Some(cur) if cur.writer.conn != caller_conn => {
                                    Err(DraftError::Locked(Box::new(cur)))
                                }
                                Some(_) => Err(DraftError::StaleRev),
                            };
                        }
                        Err(e) => return Err(e),
                    };
                    metrics::counter!("rt_drafts_total", "op" => "handoff").increment(1);
                    self.unwatch(room, kind, draft_id, target_uuid);
                    let target_anon = self
                        .hub
                        .room_member_anon_view(room, target_uuid)
                        .unwrap_or(true);
                    let msg = Utf8Bytes::from(draft_msg_for_view(
                        room,
                        kind,
                        draft_id,
                        Some(&stored),
                        target_anon,
                    ));
                    // Mark before `send_to_room_conn` so a concurrent disconnect (`hub.leave`
                    // -> `writer_left` -> `take_local_writer`) cannot race ahead of `mark_writer`
                    // and leak a dead connection ID; roll back if delivery did not reach a local member.
                    let inserted = self.mark_writer(room, target_conn);
                    let delivered = self.hub.send_to_room_conn(
                        room,
                        target_uuid,
                        Delivery::DraftFrame(room.clone(), msg, kind),
                    );
                    if !delivered {
                        if inserted {
                            self.take_local_writer(room, target_conn);
                        }
                        self.publish(&BusMsg::DeliverDraft {
                            room: room.to_string(),
                            kind,
                            draft_id: draft_id.to_string(),
                            to_conn: target_conn.to_string(),
                            from: self.instance.clone(),
                        })
                        .await;
                    }
                    self.changed_with(room, kind, draft_id, Some(Some(stored)))
                        .await;
                    return Ok(());
                }
            }
        }
    }

    /// The writer's tab is inactive (presence) or their connection left the item.
    async fn writer_away(&self, room: &Room, conn: &str) -> bool {
        match self.store.presence_list(room).await {
            Ok(entries) => match entries.get(conn) {
                Some(raw) => serde_json::from_str::<Entry>(raw).is_ok_and(|e| !e.active),
                None => true,
            },
            Err(_) => false,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn watch(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        conn: Uuid,
        tx: mpsc::Sender<Delivery>,
        grant: Grant,
        anon_view: Arc<AtomicBool>,
    ) {
        let mut w = self.watchers.lock().expect("drafts poisoned");
        let by_room = w.entry(room.clone()).or_default();
        let slot = (kind, draft_id.to_string());
        let already = by_room.get(&slot).is_some_and(|m| m.contains_key(&conn));
        if !already {
            let count = by_room.values().filter(|m| m.contains_key(&conn)).count();
            if count >= MAX_DRAFTS_PER_ROOM {
                return;
            }
        }
        by_room.entry(slot).or_default().insert(
            conn,
            Watcher {
                tx,
                grant,
                anon_view,
            },
        );
    }

    pub fn unwatch(&self, room: &Room, kind: Kind, draft_id: &str, conn: Uuid) {
        let mut w = self.watchers.lock().expect("drafts poisoned");
        let Some(by_room) = w.get_mut(room) else {
            return;
        };
        let slot = (kind, draft_id.to_string());
        if let Some(m) = by_room.get_mut(&slot) {
            m.remove(&conn);
            if m.is_empty() {
                by_room.remove(&slot);
            }
        }
        if by_room.is_empty() {
            w.remove(room);
        }
    }

    pub fn unwatch_all(&self, room: &Room, conn: Uuid) {
        let mut w = self.watchers.lock().expect("drafts poisoned");
        let Some(by_room) = w.get_mut(room) else {
            return;
        };
        by_room.retain(|_, m| {
            m.remove(&conn);
            !m.is_empty()
        });
        if by_room.is_empty() {
            w.remove(room);
        }
    }

    /// Updates the cached `Grant` of all local draft watchers for `(room, conn)` and prunes
    /// any watcher whose downgraded grant no longer permits following that draft kind.
    pub fn refresh_grant(&self, room: &Room, conn: Uuid, grant: &Grant) {
        let mut w = self.watchers.lock().expect("drafts poisoned");
        let Some(by_room) = w.get_mut(room) else {
            return;
        };
        by_room.retain(|(kind, _), m| {
            if kind.allows(grant) {
                if let Some(watcher) = m.get_mut(&conn) {
                    watcher.grant = grant.clone();
                }
            } else {
                m.remove(&conn);
            }
            !m.is_empty()
        });
        if by_room.is_empty() {
            w.remove(room);
        }
    }

    async fn publish(&self, msg: &BusMsg) {
        let text = serde_json::to_string(msg).expect("serializes");
        if let Err(e) = self.store.publish(&self.channel(), text).await {
            warn!(error = %e, "drafts: cannot publish message");
        }
    }

    /// Pushes the draft locally (using `preloaded` when already fetched/stored) and notifies
    /// other instances.
    async fn changed_with(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        preloaded: Option<Option<Draft>>,
    ) {
        self.push_with(room, kind, draft_id, preloaded, false).await;
        self.publish(&BusMsg::Changed {
            room: room.to_string(),
            kind,
            draft_id: draft_id.to_string(),
            from: self.instance.clone(),
            info_only: false,
        })
        .await;
    }

    /// Broadcasts only `DraftInfo` (e.g. `away` status change) locally and to peer instances,
    /// without re-sending full 48 KiB `Draft` HTML to active watchers.
    async fn changed_info_only(&self, room: &Room, kind: Kind, draft_id: &str, draft: Draft) {
        self.push_with(room, kind, draft_id, Some(Some(draft)), true)
            .await;
        self.publish(&BusMsg::Changed {
            room: room.to_string(),
            kind,
            draft_id: draft_id.to_string(),
            from: self.instance.clone(),
            info_only: true,
        })
        .await;
    }

    /// Content to the local watchers allowed to see it; who writes to every member
    /// (connections filter it with their grant, see `ws::rooms`).
    async fn push(&self, room: &Room, kind: Kind, draft_id: &str) {
        self.push_with(room, kind, draft_id, None, false).await;
    }

    async fn push_with(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        preloaded: Option<Option<Draft>>,
        info_only: bool,
    ) {
        let draft = match preloaded {
            Some(d) => d,
            None => match self.get(room, kind, draft_id).await {
                Ok(d) => d,
                Err(_) => return,
            },
        };
        if !info_only || draft.is_none() {
            let watchers: Vec<(Uuid, mpsc::Sender<Delivery>, bool, bool)> = {
                let mut w = self.watchers.lock().expect("drafts poisoned");
                let slot = (kind, draft_id.to_string());
                let list = w
                    .get(room)
                    .and_then(|by_room| by_room.get(&slot))
                    .map(|m| {
                        m.iter()
                            .map(|(id, w)| {
                                (
                                    *id,
                                    w.tx.clone(),
                                    kind.allows(&w.grant),
                                    w.anon_view.load(Ordering::Acquire),
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if draft.is_none()
                    && let Some(by_room) = w.get_mut(room)
                {
                    by_room.remove(&slot);
                    if by_room.is_empty() {
                        w.remove(room);
                    }
                }
                list
            };
            if !watchers.is_empty() {
                let mut plain: Option<Utf8Bytes> = None;
                let mut anon: Option<Utf8Bytes> = None;
                for (id, tx, ok, is_anon) in watchers {
                    if !ok {
                        continue;
                    }
                    let content = if is_anon {
                        anon.get_or_insert_with(|| {
                            Utf8Bytes::from(draft_msg_for_view(
                                room,
                                kind,
                                draft_id,
                                draft.as_ref(),
                                true,
                            ))
                        })
                        .clone()
                    } else {
                        plain
                            .get_or_insert_with(|| {
                                Utf8Bytes::from(draft_msg_for_view(
                                    room,
                                    kind,
                                    draft_id,
                                    draft.as_ref(),
                                    false,
                                ))
                            })
                            .clone()
                    };
                    if let Err(mpsc::error::TrySendError::Full(_)) =
                        tx.try_send(Delivery::DraftFrame(room.clone(), content, kind))
                    {
                        self.hub.close_slow(id);
                    }
                }
            }
        }
        self.note_known_slot(room, kind, draft_id, draft.is_some());
        let away = match &draft {
            Some(d) => d.handoff_open || self.writer_away(room, &d.writer.conn).await,
            None => false,
        };
        self.hub.broadcast_info(room, kind, |anon_view| {
            protocol::encode(
                &info_for_view(room, kind, draft_id, draft.as_ref(), away, anon_view),
                None,
            )
        });
    }

    /// What a member sees after subscribing: who writes each active draft (no content).
    /// Reads room presence at most once across all active drafts.
    pub async fn infos(&self, room: &Room, anon_view: bool) -> Vec<(Kind, ServerMsg)> {
        let mut out = vec![];
        let Ok(keys) = self.list_keys(room).await else {
            return out;
        };
        let mut presence: Option<Result<HashMap<String, String>, ()>> = None;
        for (kind, draft_id) in keys {
            if let Ok(Some(d)) = self.get(room, kind, &draft_id).await {
                self.note_known_slot(room, kind, &draft_id, true);
                let away = if d.handoff_open {
                    true
                } else {
                    if presence.is_none() {
                        presence = Some(self.store.presence_list(room).await.map_err(|_| ()));
                    }
                    match presence.as_ref().expect("populated") {
                        Ok(entries) => match entries.get(&d.writer.conn) {
                            Some(raw) => {
                                serde_json::from_str::<Entry>(raw).is_ok_and(|e| !e.active)
                            }
                            None => true,
                        },
                        Err(()) => false,
                    }
                };
                out.push((
                    kind,
                    info_for_view(room, kind, &draft_id, Some(&d), away, anon_view),
                ));
            }
        }
        out
    }

    /// Encodes a `ServerMsg::Draft` frame for a specific visibility class (`plain` vs `anon_view`).
    pub fn encode_draft(
        room: &Room,
        kind: Kind,
        draft_id: &str,
        draft: Option<&Draft>,
        anon_view: bool,
    ) -> String {
        draft_msg_for_view(room, kind, draft_id, draft, anon_view)
    }

    /// The writer's connection changed activity or left the room: members are told whether
    /// the draft can be taken over (`DraftInfo` only; never re-sends 48 KiB `Draft` HTML).
    /// Skips Valkey entirely for connections that never owned a draft in `room`.
    /// Pass `leaving = true` when the connection leaves/disconnects.
    pub async fn writer_left(&self, room: &Room, conn: &str, leaving: bool) {
        let was_writer = if leaving {
            self.take_local_writer(room, conn)
        } else {
            self.is_local_writer(room, conn)
        };
        if !was_writer {
            return;
        }
        let Ok(keys) = self.list_keys(room).await else {
            return;
        };
        for (kind, draft_id) in keys {
            if let Ok(Some(d)) = self.get(room, kind, &draft_id).await
                && d.writer.conn == conn
            {
                self.changed_info_only(room, kind, &draft_id, d).await;
            }
        }
    }

    /// Opens handoff (`handoff_open = true`, broadcasting `away: true`) on any draft in
    /// `room` owned by `conn` whose `kind` is no longer allowed by `grant`, so teammates
    /// can take over immediately after a partial right downgrade without waiting for disconnect.
    /// Propagates transient Valkey errors so callers can schedule a retry instead of leaving
    /// unauthorized drafts pinned with `away: false`.
    pub async fn release_unauthorized_writer(
        &self,
        room: &Room,
        conn: &str,
        grant: &Grant,
    ) -> Result<(), DraftError> {
        if !self.is_local_writer(room, conn) {
            return Ok(());
        }
        let keys = self.list_keys(room).await?;
        let mut incomplete = false;
        for (kind, draft_id) in keys {
            if kind.allows(grant) {
                continue;
            }
            let mut done = false;
            for attempt in 0..2 {
                let Some(mut d) = (match self.get(room, kind, &draft_id).await {
                    Ok(v) => v,
                    Err(_) => {
                        incomplete = true;
                        break;
                    }
                }) else {
                    done = true;
                    break;
                };
                if d.writer.conn != conn || d.handoff_open {
                    done = true;
                    break;
                }
                let expected_rev = d.rev;
                d.handoff_open = true;
                d.updated = now();
                match self
                    .store_draft(room, kind, &draft_id, &d, conn, "owner", Some(expected_rev))
                    .await
                {
                    Ok(stored) => {
                        self.changed_info_only(room, kind, &draft_id, stored).await;
                        done = true;
                        break;
                    }
                    Err(DraftError::StaleRev) if attempt == 0 => continue,
                    Err(DraftError::NotFound | DraftError::Locked(_) | DraftError::LockedImage) => {
                        done = true;
                        break;
                    }
                    Err(_) => {
                        incomplete = true;
                        break;
                    }
                }
            }
            if !done {
                incomplete = true;
            }
        }
        if incomplete {
            Err(DraftError::Unavailable)
        } else {
            Ok(())
        }
    }

    async fn resync_all_rooms(self: &Arc<Self>, stop: &mut watch::Receiver<bool>) -> bool {
        if *stop.borrow() {
            return false;
        }
        let active_rooms = self.hub.rooms();
        // Prune stale known_slots for rooms that no longer have local members.
        {
            let active_set: HashSet<&Room> = active_rooms.iter().collect();
            self.known_slots
                .lock()
                .expect("drafts poisoned")
                .retain(|r, _| active_set.contains(r));
        }
        tokio::select! {
            _ = stop.changed() => return false,
            _ = futures_util::stream::iter(active_rooms)
                .for_each_concurrent(16, |room| {
                    let this = Arc::clone(self);
                    async move {
                        let mut keys: HashSet<DraftSlot> = this
                            .list_keys(&room)
                            .await
                            .unwrap_or_default()
                            .into_iter()
                            .collect();
                        {
                            let w = this.watchers.lock().expect("drafts poisoned");
                            if let Some(by_room) = w.get(&room) {
                                for (k, id) in by_room.keys() {
                                    keys.insert((*k, id.clone()));
                                }
                            }
                        }
                        {
                            let known = this.known_slots.lock().expect("drafts poisoned");
                            if let Some(slots) = known.get(&room) {
                                for (k, id) in slots {
                                    keys.insert((*k, id.clone()));
                                }
                            }
                        }
                        for (kind, draft_id) in keys {
                            this.push(&room, kind, &draft_id).await;
                        }
                    }
                }) => {}
        }
        !*stop.borrow()
    }

    async fn deliver_remote_handoff(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        target_uuid: Uuid,
        to_conn: &str,
    ) {
        if let Some(grant) = self.hub.room_member_grant(room, target_uuid)
            && kind.allows(&grant)
            && let Ok(Some(d)) = self.get(room, kind, draft_id).await
            && d.writer.conn == to_conn
        {
            self.unwatch(room, kind, draft_id, target_uuid);
            let target_anon = self
                .hub
                .room_member_anon_view(room, target_uuid)
                .unwrap_or(true);
            let frame = Utf8Bytes::from(draft_msg_for_view(
                room,
                kind,
                draft_id,
                Some(&d),
                target_anon,
            ));
            // Mark before `send_to_room_conn` so a concurrent disconnect cannot
            // bypass `take_local_writer` and leak a dead connection ID.
            let inserted = self.mark_writer(room, to_conn);
            let sent = self.hub.send_to_room_conn(
                room,
                target_uuid,
                Delivery::DraftFrame(room.clone(), frame, kind),
            );
            if !sent {
                if inserted {
                    self.take_local_writer(room, to_conn);
                }
                // Target left concurrently before delivery: push so
                // remaining members see `away: true`.
                self.push(room, kind, draft_id).await;
            }
        }
    }

    /// Reacts to cross-instance draft updates, hand requests, and targeted handoffs.
    /// Decouples pub/sub ingestion from Valkey reads via a coalescing dirty-slot map so
    /// `sub.rx` never lags behind during bursts or reconnect gaps.
    pub async fn listen(self: Arc<Self>, cfg: Arc<Config>, stop: watch::Receiver<bool>) {
        // Maps `(room, kind, draft_id)` -> `send_content` (true if full Draft push needed).
        let dirty_slots: Arc<Mutex<DirtySlots>> = Arc::default();
        let deliveries: Arc<Mutex<PendingDeliveries>> = Arc::default();
        let gap = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let notify = Arc::new(Notify::new());

        let reader = {
            let this = Arc::clone(&self);
            let cfg = Arc::clone(&cfg);
            let mut stop = stop.clone();
            let dirty_slots = Arc::clone(&dirty_slots);
            let deliveries = Arc::clone(&deliveries);
            let gap = Arc::clone(&gap);
            let done = Arc::clone(&done);
            let notify = Arc::clone(&notify);
            async move {
                let channel = this.channel();
                let mut retry_delay = std::time::Duration::from_millis(250);
                let mut reopened = false;
                loop {
                    let mut sub =
                        match Listener::open(&cfg.valkey, "drafts", channel.clone(), &mut stop)
                            .await
                        {
                            ListenerOpen::Connected(sub) => sub,
                            ListenerOpen::Stopped | ListenerOpen::NoPerm => break,
                        };
                    let connected_at = std::time::Instant::now();
                    if reopened {
                        metrics::counter!("rt_pubsub_reconnects_total", "listener" => "drafts")
                            .increment(1);
                        gap.store(true, Ordering::Release);
                        notify.notify_one();
                    }
                    let mut closed = false;
                    loop {
                        let text = tokio::select! {
                            _ = stop.changed() => break,
                            m = sub.recv() => match m {
                                Received::Message(text) => text,
                                Received::Gap => {
                                    gap.store(true, Ordering::Release);
                                    notify.notify_one();
                                    continue;
                                }
                                Received::Closed => {
                                    closed = true;
                                    break;
                                }
                            },
                        };
                        let Ok(msg) = serde_json::from_str::<BusMsg>(&text) else {
                            continue;
                        };
                        match msg {
                            BusMsg::Changed {
                                room,
                                kind,
                                draft_id,
                                from,
                                info_only,
                            } => {
                                if from == this.instance {
                                    continue;
                                }
                                let Some(room) =
                                    Room::parse(&room, &cfg.security.allowed_itemtypes)
                                else {
                                    continue;
                                };
                                if this.hub.has_room(&room) && valid_draft_id(&draft_id) {
                                    debug!(%room, %draft_id, "drafts: remote change");
                                    let mut map =
                                        dirty_slots.lock().expect("drafts dirty poisoned");
                                    let key = (room, kind, draft_id);
                                    if map.len() >= MAX_PENDING_DIRTY_SLOTS
                                        && !map.contains_key(&key)
                                    {
                                        map.clear();
                                        gap.store(true, Ordering::Release);
                                    } else {
                                        let send_content = map.entry(key).or_insert(false);
                                        *send_content |= !info_only;
                                    }
                                    notify.notify_one();
                                }
                            }
                            BusMsg::Request {
                                room,
                                kind,
                                draft_id,
                                to_conn,
                                by,
                                from,
                            } => {
                                if from == this.instance {
                                    continue;
                                }
                                let Some(room) =
                                    Room::parse(&room, &cfg.security.allowed_itemtypes)
                                else {
                                    continue;
                                };
                                let Ok(target_uuid) = Uuid::parse_str(&to_conn) else {
                                    continue;
                                };
                                if !valid_draft_id(&draft_id) {
                                    continue;
                                }
                                let frame = Utf8Bytes::from(protocol::encode(
                                    &ServerMsg::DraftRequest {
                                        room: room.to_string(),
                                        kind,
                                        draft_id,
                                        by,
                                    },
                                    None,
                                ));
                                this.hub.send_to_room_conn(
                                    &room,
                                    target_uuid,
                                    Delivery::DraftFrame(room.clone(), frame, kind),
                                );
                            }
                            BusMsg::DeliverDraft {
                                room,
                                kind,
                                draft_id,
                                to_conn,
                                from,
                            } => {
                                if from == this.instance {
                                    continue;
                                }
                                let Some(room) =
                                    Room::parse(&room, &cfg.security.allowed_itemtypes)
                                else {
                                    continue;
                                };
                                let Ok(target_uuid) = Uuid::parse_str(&to_conn) else {
                                    continue;
                                };
                                if !valid_draft_id(&draft_id) {
                                    continue;
                                }
                                if this.hub.has_room_member(&room, target_uuid) {
                                    let mut q =
                                        deliveries.lock().expect("drafts deliveries poisoned");
                                    let key = (room, kind, draft_id);
                                    if q.len() >= MAX_PENDING_DELIVERIES && !q.contains_key(&key) {
                                        q.clear();
                                        gap.store(true, Ordering::Release);
                                    } else {
                                        q.insert(key, target_uuid);
                                    }
                                    notify.notify_one();
                                }
                            }
                        }
                    }
                    sub.quit().await;
                    if !closed || *stop.borrow() {
                        break;
                    }
                    reopened = true;
                    if connected_at.elapsed() >= std::time::Duration::from_secs(5) {
                        retry_delay = std::time::Duration::from_millis(250);
                    }
                    warn!(
                        retry_in_ms = retry_delay.as_millis() as u64,
                        "drafts listener closed, reconnecting"
                    );
                    tokio::select! {
                        _ = stop.changed() => break,
                        _ = tokio::time::sleep(retry_delay) => {}
                    }
                    retry_delay = (retry_delay * 2).min(std::time::Duration::from_secs(5));
                }
                done.store(true, Ordering::Release);
                notify.notify_one();
            }
        };

        let worker = {
            let this = Arc::clone(&self);
            let mut stop = stop;
            async move {
                loop {
                    if *stop.borrow() {
                        return;
                    }
                    let had_gap = gap.swap(false, Ordering::AcqRel);
                    if had_gap {
                        if !this.store.wait_ready(&mut stop).await {
                            return;
                        }
                        if !this.resync_all_rooms(&mut stop).await {
                            return;
                        }
                    }
                    let pending_deliveries: Vec<((Room, Kind, String), Uuid)> = {
                        let mut q = deliveries.lock().expect("drafts deliveries poisoned");
                        q.drain().collect()
                    };
                    let slot_batch: Vec<((Room, Kind, String), bool)> = {
                        let mut map = dirty_slots.lock().expect("drafts dirty poisoned");
                        map.drain().collect()
                    };
                    let did_work = !pending_deliveries.is_empty() || !slot_batch.is_empty();
                    if !pending_deliveries.is_empty() {
                        if *stop.borrow() {
                            return;
                        }
                        tokio::select! {
                            _ = stop.changed() => return,
                            _ = futures_util::stream::iter(pending_deliveries)
                                .for_each_concurrent(16, |((room, kind, draft_id), target_uuid)| {
                                    let this = Arc::clone(&this);
                                    async move {
                                        let to_conn = target_uuid.to_string();
                                        this.deliver_remote_handoff(
                                            &room,
                                            kind,
                                            &draft_id,
                                            target_uuid,
                                            &to_conn,
                                        )
                                        .await;
                                    }
                                }) => {}
                        }
                    }
                    if !slot_batch.is_empty() {
                        if *stop.borrow() {
                            return;
                        }
                        tokio::select! {
                            _ = stop.changed() => return,
                            _ = futures_util::stream::iter(slot_batch)
                                .for_each_concurrent(16, |((room, kind, draft_id), send_content)| {
                                    let this = Arc::clone(&this);
                                    async move {
                                        this.push_with(&room, kind, &draft_id, None, !send_content)
                                            .await;
                                    }
                                }) => {}
                        }
                    }
                    if did_work {
                        continue;
                    }
                    if done.load(Ordering::Acquire) || *stop.borrow() {
                        return;
                    }
                    tokio::select! {
                        _ = stop.changed() => return,
                        _ = notify.notified() => {}
                    }
                }
            }
        };

        tokio::join!(reader, worker);
    }
}

fn draft_msg_for_view(
    room: &Room,
    kind: Kind,
    draft_id: &str,
    d: Option<&Draft>,
    anon_view: bool,
) -> String {
    protocol::encode(
        &ServerMsg::Draft {
            room: room.to_string(),
            kind,
            draft_id: draft_id.to_string(),
            draft: d.map(|d| d.for_view(anon_view)),
        },
        None,
    )
}

/// Who writes (no content), whether they left or opened handoff (the draft can be taken
/// over), whether it is private so far, and its revision.
fn info_for_view(
    room: &Room,
    kind: Kind,
    draft_id: &str,
    d: Option<&Draft>,
    away: bool,
    anon_view: bool,
) -> ServerMsg {
    ServerMsg::DraftInfo {
        room: room.to_string(),
        kind,
        draft_id: draft_id.to_string(),
        writer: d.map(|d| d.writer.for_view(anon_view)),
        private: d.is_some_and(|d| d.private),
        updated: d.map(|d| d.updated),
        away,
        rev: d.map_or(0, |d| d.rev),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(flags: &[&str]) -> Grant {
        Grant::from_flags(flags.iter().map(|f| (f.to_string(), true)))
    }

    #[test]
    fn rights_per_kind_and_privacy() {
        let tech = grant(&["read", "add_followup", "see_private_followup", "add_task"]);
        let requester = grant(&["read", "add_followup"]);
        assert!(Kind::Followup.allows(&tech));
        assert!(
            !Kind::Followup.allows(&requester),
            "any followup may become private before it is sent"
        );
        assert!(!Kind::Task.allows(&tech), "tasks need see_private_task");
        assert!(!Kind::Solution.allows(&tech), "solutions need solve");
        assert!(
            Kind::Solution.allows(&grant(&["solve"])),
            "solutions are never private"
        );
    }

    #[test]
    fn draft_id_validation() {
        assert_eq!(normalize_draft_id(None), Some("default"));
        assert_eq!(normalize_draft_id(Some("abc_1-Z")), Some("abc_1-Z"));
        assert_eq!(
            normalize_draft_id(Some(&"a".repeat(32))),
            Some("a".repeat(32).as_str())
        );
        assert_eq!(normalize_draft_id(Some("")), None);
        assert_eq!(normalize_draft_id(Some(&"a".repeat(33))), None);
        assert_eq!(normalize_draft_id(Some("bad:id")), None);
        assert_eq!(normalize_draft_id(Some("bad id")), None);
        assert_eq!(normalize_draft_id(Some("é")), None);
    }

    #[test]
    fn meta_validation() {
        let mut m = BTreeMap::new();
        assert!(valid_meta(&m));
        for i in 0..MAX_META_KEYS {
            m.insert(format!("k{i}"), "v".repeat(MAX_META_VAL_BYTES));
        }
        assert!(valid_meta(&m));
        m.insert("extra".into(), "x".into());
        assert!(!valid_meta(&m), "more than 16 keys");

        let mut bad_key = BTreeMap::new();
        bad_key.insert(String::new(), "x".into());
        assert!(!valid_meta(&bad_key), "empty key");

        let mut long_key = BTreeMap::new();
        long_key.insert("k".repeat(MAX_META_KEY_BYTES + 1), "x".into());
        assert!(!valid_meta(&long_key), "key > 64 bytes");

        let mut long_val = BTreeMap::new();
        long_val.insert("k".into(), "v".repeat(MAX_META_VAL_BYTES + 1));
        assert!(!valid_meta(&long_val), "value > 256 bytes");
    }

    #[test]
    fn utf8_patch_applies_and_validates_boundaries() {
        assert_eq!(
            apply_utf8_patch("<p>Hello world</p>", 9, 4, "GLPI!").unwrap(),
            "<p>Hello GLPI!</p>"
        );
        // French accented characters & 4-byte emoji UTF-8 boundaries.
        let orig = "<p>Équipe 🚀 réseau</p>";
        let prefix = "<p>Équipe 🚀 ".len();
        let suffix = "</p>".len();
        assert_eq!(
            apply_utf8_patch(orig, prefix, suffix, "système").unwrap(),
            "<p>Équipe 🚀 système</p>"
        );
        // Split inside a multibyte UTF-8 character -> InvalidPatch (never panics).
        assert_eq!(
            apply_utf8_patch(orig, 4, 0, "x"),
            Err(DraftError::InvalidPatch)
        );
        // Overlapping prefix + suffix -> InvalidPatch.
        assert_eq!(
            apply_utf8_patch("abcd", 3, 2, ""),
            Err(DraftError::InvalidPatch)
        );
        // Overflowing MAX_HTML -> TooLarge before allocation.
        let huge = "a".repeat(MAX_HTML);
        assert_eq!(
            apply_utf8_patch(&huge, MAX_HTML, 0, "b"),
            Err(DraftError::TooLarge)
        );
    }

    #[tokio::test]
    async fn failed_write_does_not_leak_local_writers() {
        let registry = crate::registry::Registry::new(10, 100);
        let hub = Hub::new(registry);
        let drafts = Drafts::new(Store::disconnected(), hub, 3600);
        let room = Room::parse("Ticket:55", &["Ticket".into()]).unwrap();
        let holder = crate::locks::holder(Uuid::new_v4(), 1, "Alice", None, None);

        let res = drafts
            .write(
                &room,
                Kind::Followup,
                "d1",
                holder,
                "<p>hi</p>".into(),
                false,
                BTreeMap::new(),
            )
            .await;
        assert_eq!(res, Err(DraftError::Unavailable));
        assert!(
            drafts.local_writers.lock().unwrap().is_empty(),
            "failed write must not leak a local_writers entry"
        );
    }

    #[tokio::test]
    async fn slow_draft_watcher_is_closed_on_full_channel() {
        let registry = crate::registry::Registry::new(10, 100);
        let reg = registry.register(1, "hash1").unwrap();
        let hub = Hub::new(Arc::clone(&registry));
        let drafts = Drafts::new(Store::disconnected(), hub, 3600);
        let room = Room::parse("Ticket:56", &["Ticket".into()]).unwrap();
        let grant = Grant::from_flags([
            ("read".into(), true),
            ("add_followup".into(), true),
            ("see_private_followup".into(), true),
        ]);
        let (tx, _rx) = mpsc::channel(1);
        // Fill the single-slot delivery channel so the next draft push hits TrySendError::Full.
        tx.try_send(Delivery::Resync).unwrap();
        drafts.watch(
            &room,
            Kind::Followup,
            "d1",
            reg.id,
            tx,
            grant,
            Arc::new(AtomicBool::new(false)),
        );
        let draft = Draft {
            writer: crate::locks::holder(Uuid::new_v4(), 2, "Bob", None, None),
            html: "<p>hello</p>".into(),
            private: false,
            meta: BTreeMap::new(),
            updated: 1,
            rev: 1,
            handoff_open: true,
        };
        drafts
            .push_with(&room, Kind::Followup, "d1", Some(Some(draft)), false)
            .await;
        assert_eq!(
            *reg.close.borrow(),
            Some(crate::protocol::ByeReason::Slow),
            "slow draft watcher must be closed with ByeReason::Slow instead of silently dropping frames"
        );
    }

    #[tokio::test]
    async fn known_slots_tracks_active_drafts_and_clears_on_end_or_forget() {
        let registry = crate::registry::Registry::new(10, 100);
        let hub = Hub::new(registry);
        let drafts = Drafts::new(Store::disconnected(), Arc::clone(&hub), 3600);
        let room = Room::parse("Ticket:57", &["Ticket".into()]).unwrap();
        let (tx, mut rx) = mpsc::channel(4);
        let grant = Grant::from_flags([
            ("read".into(), true),
            ("add_followup".into(), true),
            ("see_private_followup".into(), true),
        ]);
        hub.join(&room, Uuid::new_v4(), tx, grant);

        let draft = Draft {
            writer: crate::locks::holder(Uuid::new_v4(), 2, "Bob", None, None),
            html: "<p>hi</p>".into(),
            private: false,
            meta: BTreeMap::new(),
            updated: 1,
            rev: 1,
            handoff_open: true,
        };
        drafts
            .push_with(&room, Kind::Followup, "default", Some(Some(draft)), false)
            .await;
        assert!(rx.try_recv().is_ok());
        assert!(
            drafts
                .known_slots
                .lock()
                .unwrap()
                .get(&room)
                .is_some_and(|s| s.contains(&(Kind::Followup, "default".into()))),
            "active draft slot must be tracked in known_slots for gap recovery"
        );

        // Ending the draft removes it from known_slots.
        drafts
            .push_with(&room, Kind::Followup, "default", Some(None), false)
            .await;
        assert!(rx.try_recv().is_ok());
        assert!(
            !drafts.known_slots.lock().unwrap().contains_key(&room),
            "ended draft slot must be removed from known_slots"
        );

        // forget_room clears all slots for a vacated room.
        drafts.note_known_slot(&room, Kind::Task, "t1", true);
        drafts.forget_room(&room);
        assert!(!drafts.known_slots.lock().unwrap().contains_key(&room));

        // resync_all_rooms returns false immediately when shutdown is requested.
        let (stop_tx, mut stop_rx) = watch::channel(true);
        assert!(!drafts.resync_all_rooms(&mut stop_rx).await);
        drop(stop_tx);
    }

    #[tokio::test]
    async fn release_unauthorized_writer_propagates_valkey_unavailable() {
        let registry = crate::registry::Registry::new(10, 100);
        let hub = Hub::new(registry);
        let drafts = Drafts::new(Store::disconnected(), Arc::clone(&hub), 3600);
        let room = Room::parse("Ticket:58", &["Ticket".into()]).unwrap();
        let read_only = Grant::from_flags([("read".into(), true)]);

        // Fast path: non-writer succeeds without touching Valkey.
        assert_eq!(
            drafts
                .release_unauthorized_writer(&room, "non-writer", &read_only)
                .await,
            Ok(())
        );

        // Marked local writer: Valkey failure must propagate so caller retries downgrade enforcement.
        drafts.mark_writer(&room, "c1");
        assert_eq!(
            drafts
                .release_unauthorized_writer(&room, "c1", &read_only)
                .await,
            Err(DraftError::Unavailable),
            "draft downgrade cleanup failure must propagate for retry"
        );
    }

    #[tokio::test]
    async fn write_lua_returns_not_found_for_missing_owner_draft_with_expected_rev() {
        use std::process::{Child, Command, Stdio};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        let Some(bin) = ["valkey-server", "redis-server"].into_iter().find(|b| {
            Command::new(b)
                .arg("--version")
                .stdout(Stdio::null())
                .status()
                .is_ok()
        }) else {
            eprintln!("skipping: valkey-server/redis-server not installed");
            return;
        };

        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("valkey.sock");
        let _child = ChildGuard(
            Command::new(bin)
                .args(["--port", "0", "--save", "", "--appendonly", "no"])
                .arg("--unixsocket")
                .arg(&socket)
                .arg("--dir")
                .arg(dir.path())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        );
        for _ in 0..500 {
            if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }

        let vcfg = crate::config::ValkeyConfig {
            url: format!("unix://{}", socket.display()),
            pool_size: 1,
            ..Default::default()
        };
        let store = Store::connect(&vcfg).await.unwrap();
        let registry = crate::registry::Registry::new(10, 100);
        let hub = Hub::new(registry);
        let drafts = Drafts::new(store, hub, 3600);
        let room = Room::parse("Ticket:59", &["Ticket".into()]).unwrap();
        let draft = Draft {
            writer: crate::locks::holder(Uuid::new_v4(), 7, "Alice", None, None),
            html: "<p>deleted</p>".into(),
            private: false,
            meta: BTreeMap::new(),
            updated: 1,
            rev: 1,
            handoff_open: true,
        };

        // mode="owner" with expected_rev=Some(1) on a missing key must return NotFound (not StaleRev).
        let res = drafts
            .store_draft(
                &room,
                Kind::Followup,
                "default",
                &draft,
                &draft.writer.conn,
                "owner",
                Some(1),
            )
            .await;
        assert_eq!(
            res,
            Err(DraftError::NotFound),
            "missing owner draft with expected_rev must return NotFound instead of StaleRev"
        );
    }
}
