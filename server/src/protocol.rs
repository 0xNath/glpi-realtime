//! Wire protocol, version 1. Text frames carry JSON: `{"v":1,"t":"<type>",...}`.
//! See docs/protocol.md.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::avatar::Avatar;
use crate::drafts::{Draft, DraftRequester, Kind};
use crate::events::{Actor, Event};
use crate::locks::{Holder, Scope};
use crate::presence::PresenceUser;

pub const VERSION: u8 = 1;

/// Exact room key for the virtual 3D GLPI World easter egg.
pub const WORLD_ROOM_KEY: &str = "World:0";
/// Allowed horizontal (`x`, `z`) half-extent of the 3D world.
pub const WORLD_XZ_BOUND: f32 = 64.0;
/// Minimum allowed vertical (`y`) coordinate in the 3D world.
pub const WORLD_Y_MIN: f32 = 0.0;
/// Maximum allowed vertical (`y`) coordinate in the 3D world.
pub const WORLD_Y_MAX: f32 = 16.0;
/// Emotes accepted in `world_move`.
pub const WORLD_EMOTES: [&str; 4] = ["wave", "coffee", "alert", "celebrate"];

/// Event kinds accepted in `world_game` (the hub's mini-games).
pub const WORLD_GAME_KINDS: [&str; 6] = ["ready", "tag", "seat", "answer", "spin", "verdict"];
/// Maximum length of a `world_game` match id (lowercase hex).
pub const WORLD_GAME_MATCH_MAX: usize = 16;
/// Maximum count of numbers in a `world_game` event.
pub const WORLD_GAME_ARGS_MAX: usize = 4;
/// Bound (inclusive, both signs) of each number in a `world_game` event.
pub const WORLD_GAME_ARG_BOUND: i32 = 1_000_000;

/// Validates a `world_game` event: `m` 1 to 16 lowercase hex digits, `k` in
/// [`WORLD_GAME_KINDS`], at most 4 numbers in `[-1_000_000, 1_000_000]`.
pub fn valid_world_game(m: &str, k: &str, a: &[i32]) -> bool {
    (1..=WORLD_GAME_MATCH_MAX).contains(&m.len())
        && m.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && WORLD_GAME_KINDS.contains(&k)
        && a.len() <= WORLD_GAME_ARGS_MAX
        && a.iter()
            .all(|n| (-WORLD_GAME_ARG_BOUND..=WORLD_GAME_ARG_BOUND).contains(n))
}

/// Validates `world_move` coordinates: all finite, `x`/`z` in `[-64, 64]`, `y` in `[0, 16]`.
pub fn valid_world_coords(x: f32, y: f32, z: f32, yaw: f32) -> bool {
    x.is_finite()
        && y.is_finite()
        && z.is_finite()
        && yaw.is_finite()
        && (-WORLD_XZ_BOUND..=WORLD_XZ_BOUND).contains(&x)
        && (-WORLD_XZ_BOUND..=WORLD_XZ_BOUND).contains(&z)
        && (WORLD_Y_MIN..=WORLD_Y_MAX).contains(&y)
}

/// Validates an optional `world_move` emote.
pub fn valid_world_emote(emote: Option<&str>) -> bool {
    emote.is_none_or(|e| WORLD_EMOTES.contains(&e))
}

/// A subscribable room: `<Itemtype>:<id>`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Room {
    pub itemtype: String,
    pub id: u64,
}

/// Longest item type accepted (a PHP class name, namespace included).
const MAX_ITEMTYPE: usize = 100;

/// A PHP class name: `Ticket`, `Glpi\CustomAsset\ServerAsset`.
fn is_class_name(s: &str) -> bool {
    let mut parts = s.split('\\');
    s.len() <= MAX_ITEMTYPE
        && parts.all(|p| {
            let mut c = p.chars();
            c.next()
                .is_some_and(|f| f.is_ascii_alphabetic() || f == '_')
                && c.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
        })
}

impl Room {
    /// Returns the virtual `"World:0"` room.
    pub fn world() -> Self {
        Self {
            itemtype: "World".to_string(),
            id: 0,
        }
    }

    /// True if this room is the virtual `"World:0"` room.
    pub fn is_world(&self) -> bool {
        self.itemtype == "World" && self.id == 0
    }

    /// `<Itemtype>:<id>`, plus the exact virtual room `"World:0"`. With an empty
    /// `allowed_itemtypes`, any item type GLPI grants (the plugin's `enabled_itemtypes`):
    /// every room needs a grant written by GLPI for that very item anyway. A non-empty list
    /// restricts them (while still permitting `"World:0"` when GLPI writes a grant for it).
    pub fn parse(s: &str, allowed_itemtypes: &[String]) -> Option<Room> {
        if s == WORLD_ROOM_KEY {
            return Some(Self::world());
        }
        let (itemtype, id) = s.split_once(':')?;
        if itemtype == "World" {
            // Strictly "World:0" only; never accept arbitrary World:<id>.
            return None;
        }
        // One name per room: digits only, no leading zero nor sign ("Ticket:09" is not 9).
        if id.starts_with('0') || !id.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let id: u64 = id.parse().ok().filter(|&n| n > 0)?;
        let allowed = if allowed_itemtypes.is_empty() {
            is_class_name(itemtype)
        } else {
            allowed_itemtypes.iter().any(|t| t == itemtype)
        };
        allowed.then(|| Room {
            itemtype: itemtype.to_string(),
            id,
        })
    }
}

impl std::fmt::Display for Room {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.itemtype, self.id)
    }
}

#[derive(Debug, Deserialize)]
pub struct Envelope {
    pub v: u8,
    /// Optional client correlation id, echoed in the reply.
    #[serde(default)]
    pub id: Option<u32>,
    #[serde(flatten)]
    pub msg: ClientMsg,
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ClientMsg {
    Sub {
        room: String,
    },
    Unsub {
        room: String,
    },
    Ping {},
    /// The tab became active or inactive (visible, focused, recently used).
    Activity {
        active: bool,
    },
    /// Take (or renew, while editing) the item's fields lock. `force`: take it from a
    /// holder whose tab is inactive.
    Lock {
        room: String,
        #[serde(default)]
        force: bool,
        #[serde(default)]
        scope: Scope,
        /// Fields held for an answer that changes the status (`solution`, `pending`).
        #[serde(default)]
        reason: Option<String>,
    },
    /// Release a lock.
    Unlock {
        room: String,
        #[serde(default)]
        scope: Scope,
    },
    /// The writer's draft (editor HTML, pasted images removed). The first one makes the
    /// sender the writer of this shared draft; `locked` when someone else is.
    Draft {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
        html: String,
        #[serde(default)]
        private: bool,
        #[serde(default)]
        meta: BTreeMap<String, String>,
    },
    /// Incremental UTF-8 prefix/suffix patch against `base_rev` of an active shared draft.
    /// Avoids re-sending full rich-text HTML on every typing pause; falls back to full `draft`
    /// when `base_rev` is stale.
    DraftPatch {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
        base_rev: u64,
        prefix: usize,
        suffix: usize,
        insert: String,
        #[serde(default)]
        private: bool,
        #[serde(default)]
        meta: BTreeMap<String, String>,
    },
    /// The writer sent or discarded the draft.
    DraftEnd {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
    },
    /// Follow (or stop following) a draft, read-only.
    DraftWatch {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
        on: bool,
    },
    /// Become the writer of a draft whose writer is inactive, gone, open for handoff, or
    /// the same user.
    DraftTake {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
    },
    /// Ask the active writer of a shared draft for the hand.
    DraftRequest {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
    },
    /// Voluntarily hand off a shared draft to a specific connection, or open it for
    /// anyone allowed to take over.
    DraftHandoff {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
        #[serde(default)]
        to_conn: Option<String>,
    },
    /// Upload a pasted image for a shared draft (base64, max 256 KiB decoded).
    DraftImagePut {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
        image_id: String,
        mime: String,
        data: String,
    },
    /// Fetch a pasted image belonging to a shared draft.
    DraftImageGet {
        room: String,
        kind: Kind,
        #[serde(default)]
        draft_id: Option<String>,
        image_id: String,
    },
    /// Follow the presence of these items without being in them (list pages). Replaces
    /// the previous set; items without a `read` grant are left out.
    Watch {
        rooms: Vec<String>,
    },
    /// Writing an answer in the timeline (`followup`, `task`, `solution`, `validation`,
    /// `document`), or `null` when done. Shown to the other members (presence).
    Compose {
        room: String,
        kind: Option<String>,
    },
    /// Ephemeral 3D position and optional emote in the virtual `"World:0"` room.
    #[serde(rename = "world_move")]
    WorldMove {
        x: f32,
        y: f32,
        z: f32,
        yaw: f32,
        #[serde(default)]
        emote: Option<String>,
    },
    /// Ephemeral mini-game event in the virtual `"World:0"` room: match id `m`, kind `k`,
    /// numbers `a` (see [`valid_world_game`]). Relayed as is, never stored.
    #[serde(rename = "world_game")]
    WorldGame {
        m: String,
        k: String,
        a: Vec<i32>,
    },
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    BadRequest,
    UnsupportedVersion,
    Forbidden,
    RateLimited,
    TooManyRooms,
    /// Someone else holds it (shared draft).
    Locked,
    /// Content larger than allowed (shared draft).
    TooLarge,
    /// Too many active drafts in this room.
    TooManyDrafts,
    Internal,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::BadRequest => "bad_request",
            ErrorCode::UnsupportedVersion => "unsupported_version",
            ErrorCode::Forbidden => "forbidden",
            ErrorCode::RateLimited => "rate_limited",
            ErrorCode::TooManyRooms => "too_many_rooms",
            ErrorCode::Locked => "locked",
            ErrorCode::TooLarge => "too_large",
            ErrorCode::TooManyDrafts => "too_many_drafts",
            ErrorCode::Internal => "internal",
        }
    }
}

#[derive(Debug, Serialize)]
pub struct UserInfo {
    pub id: u64,
    pub name: String,
}

/// Peer identity broadcast in `world_peer` (matches `UserInfo` plus optional GLPI `Avatar`).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct WorldUser {
    pub id: u64,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<Avatar>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum ServerMsg {
    Hello {
        conn: String,
        user: UserInfo,
        ping_interval: u64,
        /// Lifetime of a fields lock, seconds: holders renew it every third of it.
        lock_ttl: u64,
    },
    Subscribed {
        room: String,
    },
    Unsubscribed {
        room: String,
        /// Set when the server removed the subscription itself (rights lost).
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'static str>,
    },
    Pong {},
    Error {
        code: ErrorCode,
        message: String,
    },
    Bye {
        reason: ByeReason,
    },
    /// Everyone currently on the item (one entry per user, including the recipient).
    Presence {
        room: String,
        users: Vec<PresenceUser>,
    },
    /// Something changed on the item. No content: clients reload from GLPI.
    Event {
        room: String,
        by: Actor,
        #[serde(flatten)]
        event: Event,
    },
    /// Rights on the item may have changed: ask GLPI for a new grant, then `sub` again.
    /// No event is delivered for this room until then.
    Regrant {
        room: String,
    },
    /// Item events, list changes or notifications from GLPI may have been lost (the
    /// server's link to Valkey was cut, or it fell behind a burst): what the page shows
    /// of its items, its list and the bell may be out of date. Presence, locks and drafts
    /// are sent again by the server.
    Resync {},
    /// Reply to `watch`: the items whose presence is now followed.
    Watching {
        rooms: Vec<String>,
    },
    /// To list pages following the item: it changed (fields, status, actors, solution,
    /// approval, document; anything GLPI shows with `read`). No content.
    Changed {
        room: String,
    },
    /// A shared draft, to those who follow it (and to its new writer after a takeover or
    /// targeted handoff). `null`: sent or discarded.
    Draft {
        room: String,
        kind: Kind,
        draft_id: String,
        draft: Option<Draft>,
    },
    /// Who writes a shared draft (no content), to members who may follow it.
    /// `writer: null`: no draft any more.
    DraftInfo {
        room: String,
        kind: Kind,
        draft_id: String,
        writer: Option<Holder>,
        private: bool,
        updated: Option<u64>,
        /// The writer's tab is inactive or gone, or handoff is open: the draft can be
        /// taken over.
        away: bool,
        rev: u64,
    },
    /// An allowed member asked the active writer of a shared draft for the hand.
    DraftRequest {
        room: String,
        kind: Kind,
        draft_id: String,
        by: DraftRequester,
    },
    /// Acknowledgement that a pasted image was stored for a shared draft.
    DraftImageOk {
        room: String,
        kind: Kind,
        draft_id: String,
        image_id: String,
    },
    /// Reply to `draft_image_get`: image MIME and base64 data, or `null` if missing/expired.
    DraftImage {
        room: String,
        kind: Kind,
        draft_id: String,
        image_id: String,
        mime: Option<String>,
        data: Option<String>,
    },
    /// Who edits the item's fields (`null`: nobody). After `subscribed`, on change, and in
    /// reply to `lock` / `unlock`.
    Lock {
        room: String,
        scope: Scope,
        holder: Option<Holder>,
    },
    /// The user's notifications changed (assignment, answer on one of their tickets,
    /// read in another tab...): refresh the bell from GLPI. `alert`: play the sound here.
    Notification {
        nid: String,
        kind: String,
        /// Item concerned (`Ticket:5`), empty for a read-state change.
        room: String,
        by: Actor,
        alert: bool,
    },
    /// Ephemeral 3D position and optional emote of another technician in `"World:0"`.
    #[serde(rename = "world_peer")]
    WorldPeer {
        conn: String,
        user: WorldUser,
        x: f32,
        y: f32,
        z: f32,
        yaw: f32,
        #[serde(skip_serializing_if = "Option::is_none")]
        emote: Option<String>,
    },
    /// Another technician's mini-game event in `"World:0"` (ephemeral, never echoed back).
    #[serde(rename = "world_game_peer")]
    WorldGamePeer {
        conn: String,
        user: WorldUser,
        m: String,
        k: String,
        a: Vec<i32>,
    },
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ByeReason {
    /// Session revoked (logout, expiry, rights change).
    Revoked,
    /// Server restarting: reconnect after a delay.
    Shutdown,
    /// Too many rate-limit violations.
    Policy,
    /// Client could not keep up with outgoing messages.
    Slow,
    /// No activity within the idle timeout.
    Idle,
}

impl ByeReason {
    /// As in the close frame, logs and metrics.
    pub fn label(self) -> &'static str {
        match self {
            Self::Revoked => "revoked",
            Self::Shutdown => "shutdown",
            Self::Policy => "policy",
            Self::Slow => "slow",
            Self::Idle => "idle",
        }
    }

    /// Close code: 4001 tells the client not to reconnect until it has a new session.
    pub fn close_code(self) -> u16 {
        match self {
            Self::Revoked => 4001,
            Self::Shutdown => 1012,
            Self::Policy => 1008,
            Self::Slow => 1013,
            Self::Idle => 1001,
        }
    }
}

#[derive(Serialize)]
struct Out<'a> {
    v: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u32>,
    #[serde(flatten)]
    msg: &'a ServerMsg,
}

pub fn encode(msg: &ServerMsg, id: Option<u32>) -> String {
    serde_json::to_string(&Out {
        v: VERSION,
        id,
        msg,
    })
    .expect("server messages always serialize")
}

pub enum Decoded {
    Ok(Envelope),
    Err(ErrorCode, String, Option<u32>),
}

pub fn decode(text: &str) -> Decoded {
    // Read the version and id first so that errors can still be correlated.
    #[derive(Deserialize)]
    struct Head {
        v: Option<u8>,
        id: Option<u32>,
    }
    let head: Head = match serde_json::from_str(text) {
        Ok(h) => h,
        Err(_) => return Decoded::Err(ErrorCode::BadRequest, "invalid JSON".into(), None),
    };
    if head.v != Some(VERSION) {
        return Decoded::Err(
            ErrorCode::UnsupportedVersion,
            format!("protocol version {VERSION} required"),
            head.id,
        );
    }
    match serde_json::from_str::<Envelope>(text) {
        Ok(env) => Decoded::Ok(env),
        Err(e) => Decoded::Err(ErrorCode::BadRequest, e.to_string(), head.id),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// docs/protocol.md lists every close reason (its "Closing" table) and error code: a
    /// variant added here fails this test until it is documented.
    #[test]
    fn bye_reasons_and_error_codes_are_documented() {
        let doc = include_str!("../../docs/protocol.md");
        let name = |v: serde_json::Value| v.as_str().unwrap().to_string();
        // The matches stop compiling when a variant is added: add it to the list below.
        let reasons = {
            use ByeReason::*;
            let _all = |r: ByeReason| match r {
                Revoked | Shutdown | Policy | Slow | Idle => (),
            };
            [Revoked, Shutdown, Policy, Slow, Idle]
        };
        for r in reasons {
            let n = name(serde_json::to_value(r).unwrap());
            assert_eq!(n, r.label());
            assert!(
                doc.contains(&format!("| `{n}` | {} |", r.close_code())),
                "bye reason `{n}` (close code {}) is not in docs/protocol.md's Closing table",
                r.close_code()
            );
        }
        let codes = {
            use ErrorCode::*;
            let _all = |c: ErrorCode| match c {
                BadRequest | UnsupportedVersion | Forbidden | RateLimited | TooManyRooms
                | Locked | TooLarge | TooManyDrafts | Internal => (),
            };
            [
                BadRequest,
                UnsupportedVersion,
                Forbidden,
                RateLimited,
                TooManyRooms,
                Locked,
                TooLarge,
                TooManyDrafts,
                Internal,
            ]
        };
        let listed = &doc[doc
            .find("Error codes:")
            .expect("an \"Error codes:\" paragraph")..];
        let listed = &listed[..listed.find("\n\n").unwrap_or(listed.len())];
        for c in codes {
            assert_eq!(name(serde_json::to_value(c).unwrap()), c.as_str());
            assert!(
                listed.contains(&format!("`{}`", c.as_str())),
                "error code `{}` is not in docs/protocol.md's \"Error codes:\"",
                c.as_str()
            );
        }
    }

    fn types() -> Vec<String> {
        vec!["Ticket".into()]
    }

    #[test]
    fn rooms() {
        assert_eq!(
            Room::parse("Ticket:42", &types()),
            Some(Room {
                itemtype: "Ticket".into(),
                id: 42
            })
        );
        assert!(Room::parse("Ticket:0", &types()).is_none());
        assert!(Room::parse("Ticket:-1", &types()).is_none());
        assert!(Room::parse("Computer:1", &types()).is_none());
        assert!(Room::parse("Ticket:1:2", &types()).is_none());
        assert!(Room::parse("Ticket", &types()).is_none());
    }

    #[test]
    fn rooms_follow_glpi_without_a_list() {
        let any: Vec<String> = vec![];
        assert!(Room::parse("Computer:1", &any).is_some());
        assert_eq!(
            Room::parse("Glpi\\CustomAsset\\ServerAsset:4", &any).map(|r| r.to_string()),
            Some("Glpi\\CustomAsset\\ServerAsset:4".to_string())
        );
        for bad in [
            "Ticket:09",
            "Ticket:+9",
            "Ticket: 9",
            "9Ticket:1",
            "Tick et:1",
            "Ticket\\:1",
            "\\Ticket:1",
            ":1",
            "Ti-cket:1",
            "Ticket:0",
        ] {
            assert!(Room::parse(bad, &any).is_none(), "{bad}");
        }
        assert!(Room::parse(&format!("{}:1", "A".repeat(101)), &any).is_none());
    }

    #[test]
    fn decode_ok() {
        match decode(r#"{"v":1,"id":7,"t":"sub","room":"Ticket:3"}"#) {
            Decoded::Ok(e) => {
                assert_eq!(e.id, Some(7));
                assert_eq!(
                    e.msg,
                    ClientMsg::Sub {
                        room: "Ticket:3".into()
                    }
                );
            }
            _ => panic!(),
        }
        assert!(matches!(decode(r#"{"v":1,"t":"ping"}"#), Decoded::Ok(_)));
    }

    #[test]
    fn decode_errors() {
        assert!(matches!(
            decode("nope"),
            Decoded::Err(ErrorCode::BadRequest, _, None)
        ));
        assert!(matches!(
            decode(r#"{"v":2,"id":1,"t":"ping"}"#),
            Decoded::Err(ErrorCode::UnsupportedVersion, _, Some(1))
        ));
        assert!(matches!(
            decode(r#"{"v":1,"id":2,"t":"rm_rf"}"#),
            Decoded::Err(ErrorCode::BadRequest, _, Some(2))
        ));
        assert!(matches!(
            decode(r#"{"v":1,"t":"sub"}"#),
            Decoded::Err(ErrorCode::BadRequest, _, None)
        ));
    }

    #[test]
    fn encode_shape() {
        let s = encode(
            &ServerMsg::Subscribed {
                room: "Ticket:1".into(),
            },
            Some(3),
        );
        let v: serde_json::Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["v"], 1);
        assert_eq!(v["id"], 3);
        assert_eq!(v["t"], "subscribed");
        assert_eq!(v["room"], "Ticket:1");
        let s = encode(
            &ServerMsg::Bye {
                reason: ByeReason::Revoked,
            },
            None,
        );
        assert_eq!(s, r#"{"v":1,"t":"bye","reason":"revoked"}"#);
    }

    #[test]
    fn world_room_and_frames() {
        // Exact "World:0" works with empty or restricted allowed_itemtypes.
        let r = Room::parse("World:0", &[]).expect("World:0 allowed");
        assert!(r.is_world());
        assert_eq!(r.to_string(), "World:0");
        assert_eq!(Room::parse("World:0", &types()), Some(Room::world()));

        // Non-zero or malformed World rooms are always rejected (even if "World" is listed).
        let with_world = vec!["World".to_string(), "Ticket".to_string()];
        for bad in [
            "World:1",
            "World:42",
            "World:00",
            "World:-0",
            "World:+0",
            "World:0:1",
            "World",
            "world:0",
        ] {
            assert!(Room::parse(bad, &[]).is_none(), "empty list: {bad}");
            assert!(
                Room::parse(bad, &with_world).is_none(),
                "explicit list: {bad}"
            );
        }

        // Decode world_move with and without emote.
        match decode(r#"{"v":1,"t":"world_move","x":1.5,"y":1.7,"z":-3.25,"yaw":0.75}"#) {
            Decoded::Ok(env) => assert_eq!(
                env.msg,
                ClientMsg::WorldMove {
                    x: 1.5,
                    y: 1.7,
                    z: -3.25,
                    yaw: 0.75,
                    emote: None,
                }
            ),
            _ => panic!("expected world_move without emote"),
        }
        match decode(
            r#"{"v":1,"id":9,"t":"world_move","x":0,"y":0,"z":0,"yaw":0,"emote":"coffee"}"#,
        ) {
            Decoded::Ok(env) => {
                assert_eq!(env.id, Some(9));
                assert_eq!(
                    env.msg,
                    ClientMsg::WorldMove {
                        x: 0.0,
                        y: 0.0,
                        z: 0.0,
                        yaw: 0.0,
                        emote: Some("coffee".into()),
                    }
                );
            }
            _ => panic!("expected world_move with emote"),
        }
        // Overflowing JSON float (1e39 -> f32::INFINITY) is caught by valid_world_coords.
        match decode(r#"{"v":1,"t":"world_move","x":1e39,"y":0,"z":0,"yaw":0}"#) {
            Decoded::Ok(Envelope {
                msg: ClientMsg::WorldMove { x, y, z, yaw, .. },
                ..
            }) => assert!(!valid_world_coords(x, y, z, yaw)),
            Decoded::Err(ErrorCode::BadRequest, _, _) => {}
            _ => panic!("expected non-finite or bad_request"),
        }

        // Coordinate bounds & emotes.
        assert!(valid_world_coords(-64.0, 0.0, 64.0, -10.5));
        assert!(valid_world_coords(64.0, 16.0, -64.0, 0.0));
        assert!(!valid_world_coords(-64.1, 0.0, 0.0, 0.0));
        assert!(!valid_world_coords(64.1, 0.0, 0.0, 0.0));
        assert!(!valid_world_coords(0.0, -0.1, 0.0, 0.0));
        assert!(!valid_world_coords(0.0, 16.1, 0.0, 0.0));
        assert!(!valid_world_coords(0.0, 0.0, 64.1, 0.0));
        assert!(!valid_world_coords(f32::NAN, 0.0, 0.0, 0.0));
        assert!(!valid_world_coords(0.0, f32::INFINITY, 0.0, 0.0));
        assert!(!valid_world_coords(0.0, 0.0, 0.0, f32::NEG_INFINITY));

        assert!(valid_world_emote(None));
        for ok in ["wave", "coffee", "alert", "celebrate"] {
            assert!(valid_world_emote(Some(ok)), "{ok}");
        }
        for bad in ["", "WAVE", "dance", "ping"] {
            assert!(!valid_world_emote(Some(bad)), "{bad}");
        }

        // Encode world_peer with optional fields omitted vs present.
        let minimal = encode(
            &ServerMsg::WorldPeer {
                conn: "c-1".into(),
                user: WorldUser {
                    id: 5,
                    name: "Alice".into(),
                    avatar: None,
                },
                x: 1.5,
                y: 1.75,
                z: -3.25,
                yaw: 0.5,
                emote: None,
            },
            None,
        );
        let v: serde_json::Value = serde_json::from_str(&minimal).unwrap();
        assert_eq!(v["v"], 1);
        assert_eq!(v["t"], "world_peer");
        assert_eq!(v["conn"], "c-1");
        assert_eq!(v["user"]["id"], 5);
        assert_eq!(v["user"]["name"], "Alice");
        assert!(v["user"].get("avatar").is_none());
        assert!(v.get("emote").is_none());

        let with_emote = encode(
            &ServerMsg::WorldPeer {
                conn: "c-1".into(),
                user: WorldUser {
                    id: 5,
                    name: "Alice".into(),
                    avatar: Some(Avatar {
                        picture: String::new(),
                        initials: "AL".into(),
                        color: "#5a7f9e".into(),
                        fg: "#fff".into(),
                    }),
                },
                x: 0.0,
                y: 1.0,
                z: 2.0,
                yaw: 3.0,
                emote: Some("wave".into()),
            },
            None,
        );
        let v: serde_json::Value = serde_json::from_str(&with_emote).unwrap();
        assert_eq!(v["emote"], "wave");
        assert_eq!(v["user"]["avatar"]["initials"], "AL");
    }

    #[test]
    fn world_game_frames() {
        match decode(r#"{"v":1,"id":4,"t":"world_game","m":"0a1b","k":"answer","a":[2,-7]}"#) {
            Decoded::Ok(Envelope {
                id: Some(4),
                msg: ClientMsg::WorldGame { m, k, a },
                ..
            }) => {
                assert_eq!(
                    (m.as_str(), k.as_str(), a.as_slice()),
                    ("0a1b", "answer", &[2, -7][..])
                );
                assert!(valid_world_game(&m, &k, &a));
            }
            _ => panic!("expected world_game"),
        }
        // A number beyond i32 is a decode error, not a panic.
        assert!(matches!(
            decode(r#"{"v":1,"t":"world_game","m":"1","k":"tag","a":[3000000000]}"#),
            Decoded::Err(ErrorCode::BadRequest, _, _)
        ));

        for k in WORLD_GAME_KINDS {
            assert!(valid_world_game("f", k, &[]), "{k}");
        }
        assert!(valid_world_game(
            "0123456789abcdef",
            "verdict",
            &[1, 2, 3, 4]
        ));
        assert!(valid_world_game("a", "spin", &[-1_000_000, 1_000_000]));
        // Match id: 1..16 lowercase hex only.
        for bad_m in ["", "0123456789abcdef0", "ABC", "0aG", "g", " a", "a-b", "é"] {
            assert!(!valid_world_game(bad_m, "ready", &[]), "{bad_m:?}");
        }
        // Unknown kinds.
        for bad_k in ["", "READY", "move", "verdicts", "ready "] {
            assert!(!valid_world_game("a", bad_k, &[]), "{bad_k:?}");
        }
        // At most 4 numbers, each within [-1_000_000, 1_000_000].
        assert!(!valid_world_game("a", "tag", &[1, 2, 3, 4, 5]));
        assert!(!valid_world_game("a", "tag", &[1_000_001]));
        assert!(!valid_world_game("a", "tag", &[0, -1_000_001]));
        assert!(!valid_world_game("a", "tag", &[i32::MIN]));

        let frame = encode(
            &ServerMsg::WorldGamePeer {
                conn: "c-1".into(),
                user: WorldUser {
                    id: 5,
                    name: "Alice".into(),
                    avatar: None,
                },
                m: "0a1b".into(),
                k: "seat".into(),
                a: vec![3, -1],
            },
            None,
        );
        let v: serde_json::Value = serde_json::from_str(&frame).unwrap();
        assert_eq!(
            v,
            serde_json::json!({
                "v": 1,
                "t": "world_game_peer",
                "conn": "c-1",
                "user": {"id": 5, "name": "Alice"},
                "m": "0a1b",
                "k": "seat",
                "a": [3, -1],
            })
        );
    }
}
