//! Wire protocol, version 1. Text frames carry JSON: `{"v":1,"t":"<type>",...}`.
//! See docs/protocol.md.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::drafts::{Draft, DraftRequester, Kind};
use crate::events::{Actor, Event};
use crate::locks::{Holder, Scope};
use crate::presence::PresenceUser;

pub const VERSION: u8 = 1;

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
    /// `<Itemtype>:<id>`. With an empty `allowed_itemtypes`, any item type GLPI grants
    /// (the plugin's `enabled_itemtypes`): every room needs a grant written by GLPI for
    /// that very item anyway. A non-empty list restricts them.
    pub fn parse(s: &str, allowed_itemtypes: &[String]) -> Option<Room> {
        let (itemtype, id) = s.split_once(':')?;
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
}
