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

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

use fred::prelude::*;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::avatar::Anon;
use crate::config::Config;
use crate::events::{Delivery, Hub};
use crate::locks::Holder;
use crate::presence::{Entry, now};
use crate::protocol::{self, Room, ServerMsg};
use crate::store::{Grant, Listener, Received, Store};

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

/// Limits on pasted images attached to a shared draft.
pub const MAX_IMAGE_BYTES: usize = 256 * 1024;
pub const MAX_IMAGE_B64_BYTES: usize = MAX_IMAGE_BYTES.div_ceil(3) * 4;
/// WebSocket frame ceiling for `draft_image_put` / `draft_image` (base64 + JSON envelope).
pub const MAX_IMAGE_FRAME_BYTES: usize = 384 * 1024;
pub const MAX_IMAGES_PER_DRAFT: usize = 8;

/// `image_id`: 16..=64 lowercase hex characters (`[a-f0-9]{16,64}`).
pub fn valid_image_id(s: &str) -> bool {
    (16..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Allowed image MIME types (never SVG).
pub fn valid_image_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

/// Checks that decoded bytes start with the magic header matching `mime`.
pub fn valid_image_magic(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        _ => false,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum B64Error {
    Invalid,
    TooLarge,
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

/// Strict standard base64 decoder with an upfront decoded-byte ceiling.
pub fn decode_base64_bounded(input: &str, max_bytes: usize) -> Result<Vec<u8>, B64Error> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || !bytes.len().is_multiple_of(4) {
        return Err(B64Error::Invalid);
    }
    let max_b64 = max_bytes.div_ceil(3) * 4;
    if bytes.len() > max_b64 {
        return Err(B64Error::TooLarge);
    }
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let decoded_len = (bytes.len() / 4) * 3 - pad;
    if decoded_len == 0 {
        return Err(B64Error::Invalid);
    }
    if decoded_len > max_bytes {
        return Err(B64Error::TooLarge);
    }
    let mut out = Vec::with_capacity(decoded_len);
    let (chunks, _) = bytes.as_chunks::<4>();
    let last_idx = chunks.len() - 1;
    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx == last_idx;
        let a = b64_val(chunk[0]).ok_or(B64Error::Invalid)?;
        let b = b64_val(chunk[1]).ok_or(B64Error::Invalid)?;
        if is_last && pad == 2 {
            if chunk[2] != b'=' || chunk[3] != b'=' {
                return Err(B64Error::Invalid);
            }
            out.push((a << 2) | (b >> 4));
        } else if is_last && pad == 1 {
            let c = b64_val(chunk[2]).ok_or(B64Error::Invalid)?;
            if chunk[3] != b'=' {
                return Err(B64Error::Invalid);
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        } else {
            let c = b64_val(chunk[2]).ok_or(B64Error::Invalid)?;
            let d = b64_val(chunk[3]).ok_or(B64Error::Invalid)?;
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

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

/// Who asked the active writer of a draft for the hand.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DraftRequester {
    pub id: u64,
    pub name: String,
    pub conn: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon: Option<Anon>,
}

/// Writes a draft atomically, incrementing `rev` and maintaining the room index hash.
/// KEYS: `[draft_key, index_key]`
/// ARGV: `[expected_conn, draft_json, mode ("write" | "owner"), ttl_secs, index_field, max_drafts]`
/// Returns `[status, json]` where `status` is `"ok"`, `"locked"`, `"too_many_drafts"`, or `"not_found"`.
const WRITE: &str = r#"
local cur = redis.call('GET', KEYS[1])
local next_rev = 1
if cur then
  local decoded = cjson.decode(cur)
  if decoded.writer.conn ~= ARGV[1] then
    return {'locked', cur}
  end
  next_rev = (decoded.rev or 0) + 1
else
  if ARGV[3] == 'owner' then
    return {'not_found', ''}
  end
  if not redis.call('HGET', KEYS[2], ARGV[5]) then
    local existing = redis.call('HGETALL', KEYS[2])
    if (#existing / 2) >= tonumber(ARGV[6]) then
      return {'too_many_drafts', ''}
    end
  end
end
local obj = cjson.decode(ARGV[2])
obj.rev = next_rev
local encoded = cjson.encode(obj)
redis.call('SET', KEYS[1], encoded, 'EX', ARGV[4])
redis.call('HSET', KEYS[2], ARGV[5], '1')
redis.call('HEXPIRE', KEYS[2], ARGV[4], 'FIELDS', 1, ARGV[5])
return {'ok', encoded}
"#;

/// Stored pasted image for a shared draft.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DraftImage {
    pub mime: String,
    pub data: String,
}

/// Deletes the draft if `writer.conn == ARGV[1]`, removes it from the room index hash,
/// and deletes any pasted images attached to it.
/// KEYS: `[draft_key, index_key, image_index_key]`
/// ARGV: `[expected_conn, index_field, image_key_prefix]`
const END: &str = r#"
local cur = redis.call('GET', KEYS[1])
if cur and cjson.decode(cur).writer.conn == ARGV[1] then
  redis.call('DEL', KEYS[1])
  redis.call('HDEL', KEYS[2], ARGV[2])
  local imgs = redis.call('HGETALL', KEYS[3])
  for i = 1, #imgs, 2 do
    redis.call('DEL', ARGV[3] .. imgs[i])
  end
  redis.call('DEL', KEYS[3])
  return 1
end
return 0
"#;

/// Stores a pasted image for a draft if no writer owns the draft yet or the caller is the
/// writer, enforcing `MAX_IMAGES_PER_DRAFT`.
/// KEYS: `[draft_key, image_key, image_index_key]`
/// ARGV: `[caller_conn, image_id, image_json, ttl_secs, max_images]`
const PUT_IMAGE: &str = r#"
local cur = redis.call('GET', KEYS[1])
if cur and cjson.decode(cur).writer.conn ~= ARGV[1] then
  return 'locked'
end
if not redis.call('HGET', KEYS[3], ARGV[2]) then
  local existing = redis.call('HGETALL', KEYS[3])
  if (#existing / 2) >= tonumber(ARGV[5]) then
    return 'too_many'
  end
end
redis.call('SET', KEYS[2], ARGV[3], 'EX', ARGV[4])
redis.call('HSET', KEYS[3], ARGV[2], '1')
redis.call('HEXPIRE', KEYS[3], ARGV[4], 'FIELDS', 1, ARGV[2])
return 'ok'
"#;

#[derive(Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum BusMsg {
    Changed {
        room: String,
        kind: Kind,
        draft_id: String,
        from: String,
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
}

type WatchKey = (Room, Kind, String);

pub struct Drafts {
    store: Store,
    hub: Arc<Hub>,
    instance: String,
    ttl_secs: u64,
    watchers: Mutex<HashMap<WatchKey, HashMap<Uuid, Watcher>>>,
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
        })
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

    fn image_key_prefix(&self, room: &Room, kind: Kind, draft_id: &str) -> String {
        format!(
            "{}di:{room}:{}:{draft_id}:",
            self.store.prefix(),
            kind.as_str()
        )
    }

    fn image_key(&self, room: &Room, kind: Kind, draft_id: &str, image_id: &str) -> String {
        format!("{}{image_id}", self.image_key_prefix(room, kind, draft_id))
    }

    fn image_index_key(&self, room: &Room, kind: Kind, draft_id: &str) -> String {
        format!(
            "{}dil:{room}:{}:{draft_id}",
            self.store.prefix(),
            kind.as_str()
        )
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
            .store_draft(room, kind, draft_id, &draft, &expected_conn, "write")
            .await
        {
            Ok(_) => {
                metrics::counter!("rt_drafts_total", "op" => "write").increment(1);
                self.changed(room, kind, draft_id).await;
                Ok(())
            }
            Err(DraftError::Locked(cur)) => {
                metrics::counter!("rt_drafts_total", "op" => "locked").increment(1);
                Err(DraftError::Locked(cur))
            }
            Err(e) => Err(e),
        }
    }

    async fn store_draft(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        draft: &Draft,
        expected_conn: &str,
        mode: &str,
    ) -> Result<Draft, DraftError> {
        let json = serde_json::to_string(draft).expect("draft serializes");
        let keys = vec![self.key(room, kind, draft_id), self.index_key(room)];
        let args = vec![
            expected_conn.to_string(),
            json,
            mode.to_string(),
            self.ttl_secs.to_string(),
            Self::index_field(kind, draft_id),
            MAX_DRAFTS_PER_ROOM.to_string(),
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
            Some("too_many_drafts") => Err(DraftError::TooManyDrafts),
            Some("not_found") => Err(DraftError::NotFound),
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
            Ok(1) => self.changed(room, kind, draft_id).await,
            Ok(_) => {}
            Err(e) => warn!(error = %e, %room, "drafts: end failed"),
        }
    }

    /// Stores a pasted image for a shared draft after validating MIME, size, and magic bytes.
    #[allow(clippy::too_many_arguments)]
    pub async fn put_image(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        image_id: &str,
        mime: &str,
        data: &str,
        caller_conn: &str,
        grant: &Grant,
    ) -> Result<(), DraftError> {
        if !kind.allows(grant) {
            return Err(DraftError::Forbidden);
        }
        if !valid_image_id(image_id) || !valid_image_mime(mime) {
            return Err(DraftError::InvalidImage);
        }
        let decoded = match decode_base64_bounded(data, MAX_IMAGE_BYTES) {
            Ok(bytes) => bytes,
            Err(B64Error::TooLarge) => return Err(DraftError::TooLarge),
            Err(B64Error::Invalid) => return Err(DraftError::InvalidImage),
        };
        if !valid_image_magic(mime, &decoded) {
            return Err(DraftError::InvalidImage);
        }
        let img = DraftImage {
            mime: mime.to_string(),
            data: data.to_string(),
        };
        let json = serde_json::to_string(&img).expect("draft image serializes");
        let keys = vec![
            self.key(room, kind, draft_id),
            self.image_key(room, kind, draft_id, image_id),
            self.image_index_key(room, kind, draft_id),
        ];
        let args = vec![
            caller_conn.to_string(),
            image_id.to_string(),
            json,
            self.ttl_secs.to_string(),
            MAX_IMAGES_PER_DRAFT.to_string(),
        ];
        let res: String = self
            .store
            .with(
                "draft",
                |c| async move { c.eval(PUT_IMAGE, keys, args).await },
            )
            .await
            .map_err(|e| {
                warn!(error = %e, %room, "drafts: put_image failed");
                DraftError::Unavailable
            })?;
        match res.as_str() {
            "ok" => Ok(()),
            "locked" => Err(DraftError::LockedImage),
            "too_many" => Err(DraftError::TooManyImages),
            _ => Err(DraftError::Unavailable),
        }
    }

    /// Reads a pasted image belonging to a shared draft.
    pub async fn get_image(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        image_id: &str,
        grant: &Grant,
    ) -> Result<Option<DraftImage>, DraftError> {
        if !kind.allows(grant) {
            return Err(DraftError::Forbidden);
        }
        if !valid_image_id(image_id) {
            return Err(DraftError::InvalidImage);
        }
        let raw: Option<String> = self
            .store
            .with("draft", |c| async move {
                c.get(self.image_key(room, kind, draft_id, image_id)).await
            })
            .await
            .map_err(|_| DraftError::Unavailable)?;
        Ok(raw.and_then(|r| serde_json::from_str(&r).ok()))
    }

    /// Takes over a draft whose writer is inactive/gone, open for handoff, or the same user.
    /// Returns it, now ours.
    pub async fn take(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        me: Holder,
        grant: &Grant,
    ) -> Result<Option<Draft>, DraftError> {
        let Some(mut d) = self.get(room, kind, draft_id).await? else {
            return Ok(None);
        };
        if !kind.allows(grant) {
            return Ok(None);
        }
        let prev_conn = d.writer.conn.clone();
        let can_take = d.writer.conn == me.conn
            || d.writer.id == me.id
            || d.handoff_open
            || self.writer_away(room, &d.writer.conn).await;
        if !can_take {
            return Err(DraftError::Locked(Box::new(d)));
        }
        d.writer = me;
        d.handoff_open = false;
        d.updated = now();
        let stored = match self
            .store_draft(room, kind, draft_id, &d, &prev_conn, "owner")
            .await
        {
            Ok(s) => s,
            Err(DraftError::NotFound) => return Ok(None),
            Err(e) => return Err(e),
        };
        metrics::counter!("rt_drafts_total", "op" => "take").increment(1);
        self.changed(room, kind, draft_id).await;
        Ok(Some(stored))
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
        let msg = protocol::encode(
            &ServerMsg::DraftRequest {
                room: room.to_string(),
                kind,
                draft_id: draft_id.to_string(),
                by: by.clone(),
            },
            None,
        );
        let delivered = Uuid::parse_str(&d.writer.conn)
            .ok()
            .is_some_and(|u| self.hub.send_to_room_conn(room, u, Delivery::Text(msg)));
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
        let Some(mut d) = self.get(room, kind, draft_id).await? else {
            return Err(DraftError::NotFound);
        };
        if d.writer.conn != caller_conn {
            return Err(DraftError::Locked(Box::new(d)));
        }
        match to_conn {
            None => {
                d.handoff_open = true;
                d.updated = now();
                self.store_draft(room, kind, draft_id, &d, caller_conn, "owner")
                    .await?;
                metrics::counter!("rt_drafts_total", "op" => "handoff").increment(1);
                self.changed(room, kind, draft_id).await;
                Ok(())
            }
            Some(target_conn) => {
                let target_uuid =
                    Uuid::parse_str(target_conn).map_err(|_| DraftError::InvalidTarget)?;
                if target_conn == caller_conn {
                    return Ok(());
                }
                if let Some(target_grant) = self.hub.room_member_grant(room, target_uuid)
                    && !kind.allows(&target_grant)
                {
                    return Err(DraftError::Forbidden);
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
                let stored = self
                    .store_draft(room, kind, draft_id, &d, caller_conn, "owner")
                    .await?;
                metrics::counter!("rt_drafts_total", "op" => "handoff").increment(1);
                self.unwatch(room, kind, draft_id, target_uuid);
                let msg = draft_msg(room, kind, draft_id, Some(&stored));
                let delivered = self
                    .hub
                    .send_to_room_conn(room, target_uuid, Delivery::Text(msg));
                if !delivered {
                    self.publish(&BusMsg::DeliverDraft {
                        room: room.to_string(),
                        kind,
                        draft_id: draft_id.to_string(),
                        to_conn: target_conn.to_string(),
                        from: self.instance.clone(),
                    })
                    .await;
                }
                self.changed(room, kind, draft_id).await;
                Ok(())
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

    pub fn watch(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        conn: Uuid,
        tx: mpsc::Sender<Delivery>,
        grant: Grant,
    ) {
        self.watchers
            .lock()
            .expect("drafts poisoned")
            .entry((room.clone(), kind, draft_id.to_string()))
            .or_default()
            .insert(conn, Watcher { tx, grant });
    }

    pub fn unwatch(&self, room: &Room, kind: Kind, draft_id: &str, conn: Uuid) {
        let mut w = self.watchers.lock().expect("drafts poisoned");
        let k = (room.clone(), kind, draft_id.to_string());
        if let Some(m) = w.get_mut(&k) {
            m.remove(&conn);
            if m.is_empty() {
                w.remove(&k);
            }
        }
    }

    pub fn unwatch_all(&self, room: &Room, conn: Uuid) {
        let mut w = self.watchers.lock().expect("drafts poisoned");
        w.retain(|(r, _, _), m| {
            if r == room {
                m.remove(&conn);
                !m.is_empty()
            } else {
                true
            }
        });
    }

    async fn publish(&self, msg: &BusMsg) {
        let text = serde_json::to_string(msg).expect("serializes");
        if let Err(e) = self.store.publish(&self.channel(), text).await {
            warn!(error = %e, "drafts: cannot publish message");
        }
    }

    /// Re-reads the draft and pushes it here, then tells the other instances.
    async fn changed(&self, room: &Room, kind: Kind, draft_id: &str) {
        self.push(room, kind, draft_id).await;
        self.publish(&BusMsg::Changed {
            room: room.to_string(),
            kind,
            draft_id: draft_id.to_string(),
            from: self.instance.clone(),
        })
        .await;
    }

    /// Content to the local watchers allowed to see it; who writes to every member
    /// (connections filter it with their grant, see `ws::rooms`).
    async fn push(&self, room: &Room, kind: Kind, draft_id: &str) {
        let Ok(draft) = self.get(room, kind, draft_id).await else {
            return;
        };
        let watchers: Vec<(mpsc::Sender<Delivery>, bool)> = self
            .watchers
            .lock()
            .expect("drafts poisoned")
            .get(&(room.clone(), kind, draft_id.to_string()))
            .map(|m| {
                m.values()
                    .map(|w| (w.tx.clone(), kind.allows(&w.grant)))
                    .collect()
            })
            .unwrap_or_default();
        let content = draft_msg(room, kind, draft_id, draft.as_ref());
        for (tx, ok) in watchers {
            if ok {
                let _ = tx.try_send(Delivery::Text(content.clone()));
            }
        }
        let away = match &draft {
            Some(d) => d.handoff_open || self.writer_away(room, &d.writer.conn).await,
            None => false,
        };
        self.hub.broadcast_info(
            room,
            &info(room, kind, draft_id, draft.as_ref(), away),
            kind,
        );
    }

    /// What a member sees after subscribing: who writes each active draft (no content).
    pub async fn infos(&self, room: &Room) -> Vec<(Kind, ServerMsg)> {
        let mut out = vec![];
        let Ok(keys) = self.list_keys(room).await else {
            return out;
        };
        for (kind, draft_id) in keys {
            if let Ok(Some(d)) = self.get(room, kind, &draft_id).await {
                let away = d.handoff_open || self.writer_away(room, &d.writer.conn).await;
                out.push((kind, info(room, kind, &draft_id, Some(&d), away)));
            }
        }
        out
    }

    /// The content for one connection that just joined.
    pub async fn content(
        &self,
        room: &Room,
        kind: Kind,
        draft_id: &str,
        grant: &Grant,
    ) -> Option<String> {
        if !kind.allows(grant) {
            return None;
        }
        let d = self.get(room, kind, draft_id).await.ok()?;
        Some(draft_msg(room, kind, draft_id, d.as_ref()))
    }

    /// The writer's connection is gone (or changed activity): members are told whether
    /// the draft can be taken over.
    pub async fn writer_left(&self, room: &Room, conn: &str) {
        let Ok(keys) = self.list_keys(room).await else {
            return;
        };
        for (kind, draft_id) in keys {
            if self
                .get(room, kind, &draft_id)
                .await
                .ok()
                .flatten()
                .is_some_and(|d| d.writer.conn == conn)
            {
                self.changed(room, kind, &draft_id).await;
            }
        }
    }

    pub async fn listen(self: Arc<Self>, cfg: Arc<Config>, mut stop: watch::Receiver<bool>) {
        let Some(mut sub) = Listener::open(&cfg.valkey, "drafts", self.channel(), &mut stop).await
        else {
            return;
        };
        loop {
            tokio::select! {
                _ = stop.changed() => break,
                m = sub.recv() => {
                    let text = match m {
                        Received::Message(text) => text,
                        // Changes may have been missed: every draft of the local rooms is
                        // read again and pushed (an ended one as `null`).
                        Received::Gap => {
                            for room in self.hub.rooms() {
                                let mut keys: HashSet<(Kind, String)> = self
                                    .list_keys(&room)
                                    .await
                                    .unwrap_or_default()
                                    .into_iter()
                                    .collect();
                                {
                                    let w = self.watchers.lock().expect("drafts poisoned");
                                    for (r, k, id) in w.keys() {
                                        if r == &room {
                                            keys.insert((*k, id.clone()));
                                        }
                                    }
                                }
                                for (kind, draft_id) in keys {
                                    self.push(&room, kind, &draft_id).await;
                                }
                            }
                            continue;
                        }
                        Received::Closed => break,
                    };
                    let Ok(msg) = serde_json::from_str::<BusMsg>(&text) else { continue };
                    match msg {
                        BusMsg::Changed { room, kind, draft_id, from } => {
                            if from == self.instance {
                                continue;
                            }
                            let Some(room) = Room::parse(&room, &cfg.security.allowed_itemtypes) else { continue };
                            if self.hub.has_room(&room) && valid_draft_id(&draft_id) {
                                debug!(%room, %draft_id, "drafts: remote change");
                                self.push(&room, kind, &draft_id).await;
                            }
                        }
                        BusMsg::Request { room, kind, draft_id, to_conn, by, from } => {
                            if from == self.instance {
                                continue;
                            }
                            let Some(room) = Room::parse(&room, &cfg.security.allowed_itemtypes) else { continue };
                            let Ok(target_uuid) = Uuid::parse_str(&to_conn) else { continue };
                            if !valid_draft_id(&draft_id) {
                                continue;
                            }
                            let frame = protocol::encode(
                                &ServerMsg::DraftRequest {
                                    room: room.to_string(),
                                    kind,
                                    draft_id,
                                    by,
                                },
                                None,
                            );
                            self.hub.send_to_room_conn(&room, target_uuid, Delivery::Text(frame));
                        }
                        BusMsg::DeliverDraft { room, kind, draft_id, to_conn, from } => {
                            if from == self.instance {
                                continue;
                            }
                            let Some(room) = Room::parse(&room, &cfg.security.allowed_itemtypes) else { continue };
                            let Ok(target_uuid) = Uuid::parse_str(&to_conn) else { continue };
                            if !valid_draft_id(&draft_id) {
                                continue;
                            }
                            if let Some(grant) = self.hub.room_member_grant(&room, target_uuid)
                                && kind.allows(&grant)
                                && let Ok(Some(d)) = self.get(&room, kind, &draft_id).await
                            {
                                self.unwatch(&room, kind, &draft_id, target_uuid);
                                let frame = draft_msg(&room, kind, &draft_id, Some(&d));
                                self.hub.send_to_room_conn(&room, target_uuid, Delivery::Text(frame));
                            }
                        }
                    }
                }
            }
        }
        sub.quit().await;
    }
}

fn draft_msg(room: &Room, kind: Kind, draft_id: &str, d: Option<&Draft>) -> String {
    protocol::encode(
        &ServerMsg::Draft {
            room: room.to_string(),
            kind,
            draft_id: draft_id.to_string(),
            draft: d.cloned(),
        },
        None,
    )
}

/// Who writes (no content), whether they left or opened handoff (the draft can be taken
/// over), whether it is private so far, and its revision.
fn info(room: &Room, kind: Kind, draft_id: &str, d: Option<&Draft>, away: bool) -> ServerMsg {
    ServerMsg::DraftInfo {
        room: room.to_string(),
        kind,
        draft_id: draft_id.to_string(),
        writer: d.map(|d| d.writer.clone()),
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
    fn image_validation_and_magic_bytes() {
        assert!(valid_image_id("0123456789abcdef"));
        assert!(valid_image_id(&"a".repeat(64)));
        assert!(!valid_image_id("0123456789abcde")); // 15 chars
        assert!(!valid_image_id(&"a".repeat(65)));
        assert!(!valid_image_id("0123456789ABCDEF")); // uppercase rejected
        assert!(!valid_image_id("0123456789abcdeg")); // non-hex

        assert!(valid_image_mime("image/png"));
        assert!(valid_image_mime("image/jpeg"));
        assert!(valid_image_mime("image/gif"));
        assert!(valid_image_mime("image/webp"));
        assert!(!valid_image_mime("image/svg+xml"));
        assert!(!valid_image_mime("text/html"));

        assert!(valid_image_magic("image/png", b"\x89PNG\r\n\x1a\nxxxx"));
        assert!(!valid_image_magic("image/png", b"<svg></svg>"));
        assert!(valid_image_magic("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(!valid_image_magic("image/jpeg", b"\x89PNG\r\n\x1a\n"));
        assert!(valid_image_magic("image/gif", b"GIF89a\x01\x00"));
        assert!(valid_image_magic("image/gif", b"GIF87a\x01\x00"));
        assert!(valid_image_magic("image/webp", b"RIFF\x10\x00\x00\x00WEBP"));
        assert!(!valid_image_magic(
            "image/webp",
            b"RIFF\x10\x00\x00\x00AVI "
        ));
        assert!(!valid_image_magic("image/webp", b"RIFF1234"));
    }

    #[test]
    fn base64_decoder_bounds_and_padding() {
        // "hello" -> "aGVsbG8="
        assert_eq!(decode_base64_bounded("aGVsbG8=", 16).unwrap(), b"hello");
        // "hi" -> "aGk="
        assert_eq!(decode_base64_bounded("aGk=", 16).unwrap(), b"hi");
        // "a" -> "YQ=="
        assert_eq!(decode_base64_bounded("YQ==", 16).unwrap(), b"a");
        // "abc" -> "YWJj"
        assert_eq!(decode_base64_bounded("YWJj", 16).unwrap(), b"abc");

        assert_eq!(decode_base64_bounded("", 16), Err(B64Error::Invalid));
        assert_eq!(decode_base64_bounded("abc", 16), Err(B64Error::Invalid));
        assert_eq!(
            decode_base64_bounded("aGVs!G8=", 16),
            Err(B64Error::Invalid)
        );
        assert_eq!(
            decode_base64_bounded("aGVsbG8=", 4),
            Err(B64Error::TooLarge)
        );
    }
}
