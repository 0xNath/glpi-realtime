//! Cross-language contract checks: Rust <-> TypeScript <-> PHP.
//!
//! Ensures shared constants, enum variants, protocol message tags, and serialized
//! wire frames stay identical across `server/`, `client/`, and `plugin/`.

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::process::{Command, Stdio};

use glpi_realtime::drafts::{self, Draft, DraftRequester, Kind};
use glpi_realtime::events::{self, Actor, Event, ItemRef, Visibility};
use glpi_realtime::locks::{Holder, Scope};
use glpi_realtime::presence::PresenceUser;
use glpi_realtime::protocol::{
    self, ByeReason, ClientMsg, Decoded, ErrorCode, ServerMsg, UserInfo, WorldUser,
};

const PROTOCOL_TS: &str = include_str!("../../client/src/protocol.ts");
const DRAFTS_TS: &str = include_str!("../../client/src/drafts.ts");
const EVENTS_PHP: &str = include_str!("../../plugin/src/Events.php");

/// Extracts the body of `export type <name> = ...;` from a TypeScript source file.
fn ts_type_block<'a>(src: &'a str, name: &str) -> &'a str {
    let needle = format!("export type {name} =");
    let start = src
        .find(&needle)
        .unwrap_or_else(|| panic!("missing `{needle}` in TypeScript source"))
        + needle.len();
    let rest = &src[start..];
    // End of the top-level type alias statement (`;\n` or `;` at EOF).
    let end = rest
        .find(";\n")
        .or_else(|| rest.rfind(';'))
        .unwrap_or_else(|| panic!("unterminated type `{name}`"));
    &rest[..end]
}

/// Extracts quoted string literals (`"..."`) from a TypeScript string-literal union.
fn ts_string_union(src: &str, name: &str) -> BTreeSet<String> {
    let block = ts_type_block(src, name);
    let mut out = BTreeSet::new();
    let mut rest = block;
    while let Some(i) = rest.find('"') {
        rest = &rest[i + 1..];
        let j = rest
            .find('"')
            .unwrap_or_else(|| panic!("unterminated string literal in `{name}`"));
        out.insert(rest[..j].to_string());
        rest = &rest[j + 1..];
    }
    assert!(!out.is_empty(), "empty union for `{name}`");
    out
}

/// Extracts every `t: "<tag>"` discriminant from a TypeScript discriminated union.
fn ts_tagged_union_tags(src: &str, name: &str) -> BTreeSet<String> {
    let block = ts_type_block(src, name);
    let mut out = BTreeSet::new();
    let mut rest = block;
    while let Some(i) = rest.find("t: \"") {
        rest = &rest[i + 4..];
        let j = rest
            .find('"')
            .unwrap_or_else(|| panic!("unterminated tag in `{name}`"));
        out.insert(rest[..j].to_string());
        rest = &rest[j + 1..];
    }
    assert!(!out.is_empty(), "no `t` tags found for `{name}`");
    out
}

/// Evaluates a simple integer constant expression (`48 * 1024`, `64`, `4001`, `1000`).
fn parse_int_expr(expr: &str) -> usize {
    expr.trim()
        .split('*')
        .map(|part| {
            part.trim()
                .replace('_', "")
                .parse::<usize>()
                .unwrap_or_else(|e| panic!("cannot parse integer `{part}` in `{expr}`: {e}"))
        })
        .product()
}

/// Extracts the RHS of `const <name> = <expr>;` (JS/TS or PHP).
fn extract_const(src: &str, needle: &str) -> usize {
    let start = src
        .find(needle)
        .unwrap_or_else(|| panic!("missing `{needle}`"))
        + needle.len();
    let rest = &src[start..];
    let end = rest
        .find(';')
        .unwrap_or_else(|| panic!("missing `;` after `{needle}`"));
    parse_int_expr(&rest[..end])
}

fn sample_holder() -> Holder {
    Holder {
        conn: "conn-1".into(),
        id: 5,
        name: "Alice".into(),
        since: 1_700_000_000,
        avatar: None,
        reason: None,
        anon: None,
    }
}

/// One sample frame for every `ServerMsg` variant, guarded by an exhaustive match.
fn all_server_messages() -> Vec<ServerMsg> {
    let msgs = vec![
        ServerMsg::Hello {
            conn: "conn-1".into(),
            user: UserInfo {
                id: 5,
                name: "Alice".into(),
            },
            ping_interval: 25,
            lock_ttl: 30,
        },
        ServerMsg::Subscribed {
            room: "Ticket:1".into(),
        },
        ServerMsg::Unsubscribed {
            room: "Ticket:1".into(),
            reason: Some("forbidden"),
        },
        ServerMsg::Pong {},
        ServerMsg::Error {
            code: ErrorCode::Locked,
            message: "held".into(),
        },
        ServerMsg::Bye {
            reason: ByeReason::Revoked,
        },
        ServerMsg::Presence {
            room: "Ticket:1".into(),
            users: vec![PresenceUser {
                id: 5,
                name: "Alice".into(),
                since: 1_700_000_000,
                active: true,
                avatar: None,
                composing: None,
                anon: None,
            }],
        },
        ServerMsg::Event {
            room: "Ticket:1".into(),
            by: Actor {
                id: 5,
                name: "Alice".into(),
                anon: None,
            },
            event: Event {
                kind: "item.update".into(),
                item: Some(ItemRef {
                    itemtype: "ITILFollowup".into(),
                    id: 12,
                }),
                fields: vec!["status".into()],
                vis: Visibility::default(),
            },
        },
        ServerMsg::Regrant {
            room: "Ticket:1".into(),
        },
        ServerMsg::Resync {},
        ServerMsg::Watching {
            rooms: vec!["Ticket:1".into()],
        },
        ServerMsg::Changed {
            room: "Ticket:1".into(),
        },
        ServerMsg::Draft {
            room: "Ticket:1".into(),
            kind: Kind::Followup,
            draft_id: "d-1".into(),
            draft: Some(Draft {
                writer: sample_holder(),
                html: "<p>hello</p>".into(),
                private: false,
                meta: BTreeMap::new(),
                updated: 1_700_000_001,
                rev: 1,
                handoff_open: false,
            }),
        },
        ServerMsg::DraftInfo {
            room: "Ticket:1".into(),
            kind: Kind::Followup,
            draft_id: "d-1".into(),
            writer: Some(sample_holder()),
            private: false,
            updated: Some(1_700_000_001),
            away: false,
            rev: 1,
        },
        ServerMsg::DraftRequest {
            room: "Ticket:1".into(),
            kind: Kind::Followup,
            draft_id: "d-1".into(),
            by: DraftRequester {
                id: 6,
                name: "Bob".into(),
                conn: "conn-2".into(),
                anon: None,
            },
        },
        ServerMsg::DraftImageOk {
            room: "Ticket:1".into(),
            kind: Kind::Followup,
            draft_id: "d-1".into(),
            image_id: "img-1".into(),
        },
        ServerMsg::DraftImage {
            room: "Ticket:1".into(),
            kind: Kind::Followup,
            draft_id: "d-1".into(),
            image_id: "img-1".into(),
            mime: Some("image/png".into()),
            data: Some("iVBORw0KGgo=".into()),
        },
        ServerMsg::Lock {
            room: "Ticket:1".into(),
            scope: Scope::Fields,
            holder: Some(sample_holder()),
        },
        ServerMsg::Notification {
            nid: "n-1".into(),
            kind: "assigned".into(),
            room: "Ticket:1".into(),
            by: Actor {
                id: 5,
                name: "Alice".into(),
                anon: None,
            },
            alert: true,
        },
        ServerMsg::WorldPeer {
            conn: "conn-1".into(),
            user: WorldUser {
                id: 5,
                name: "Alice".into(),
                avatar: None,
            },
            x: 1.5,
            y: 1.75,
            z: -3.25,
            yaw: 0.75,
            emote: Some("wave".into()),
        },
        ServerMsg::WorldGamePeer {
            conn: "conn-1".into(),
            user: WorldUser {
                id: 5,
                name: "Alice".into(),
                avatar: None,
            },
            m: "0a1b".into(),
            k: "answer".into(),
            a: vec![2, -7],
        },
    ];
    // Compile-time exhaustiveness check: adding a variant to `ServerMsg` fails here.
    let _exhaustive = |m: &ServerMsg| match m {
        ServerMsg::Hello { .. }
        | ServerMsg::Subscribed { .. }
        | ServerMsg::Unsubscribed { .. }
        | ServerMsg::Pong {}
        | ServerMsg::Error { .. }
        | ServerMsg::Bye { .. }
        | ServerMsg::Presence { .. }
        | ServerMsg::Event { .. }
        | ServerMsg::Regrant { .. }
        | ServerMsg::Resync {}
        | ServerMsg::Watching { .. }
        | ServerMsg::Changed { .. }
        | ServerMsg::Draft { .. }
        | ServerMsg::DraftInfo { .. }
        | ServerMsg::DraftRequest { .. }
        | ServerMsg::DraftImageOk { .. }
        | ServerMsg::DraftImage { .. }
        | ServerMsg::Lock { .. }
        | ServerMsg::Notification { .. }
        | ServerMsg::WorldPeer { .. }
        | ServerMsg::WorldGamePeer { .. } => (),
    };
    for m in &msgs {
        _exhaustive(m);
    }
    msgs
}

/// One sample wire frame for every `ClientMsg` variant, guarded by an exhaustive match.
fn all_client_frames() -> Vec<(&'static str, &'static str)> {
    let frames = vec![
        ("sub", r#"{"v":1,"id":1,"t":"sub","room":"Ticket:1"}"#),
        ("unsub", r#"{"v":1,"id":2,"t":"unsub","room":"Ticket:1"}"#),
        ("ping", r#"{"v":1,"t":"ping"}"#),
        ("activity", r#"{"v":1,"t":"activity","active":true}"#),
        (
            "lock",
            r#"{"v":1,"id":3,"t":"lock","room":"Ticket:1","force":false,"scope":"fields","reason":"solution"}"#,
        ),
        (
            "unlock",
            r#"{"v":1,"id":4,"t":"unlock","room":"Ticket:1","scope":"fields"}"#,
        ),
        (
            "draft",
            r#"{"v":1,"id":5,"t":"draft","room":"Ticket:1","kind":"followup","html":"<p>hi</p>","private":false}"#,
        ),
        (
            "draft_end",
            r#"{"v":1,"t":"draft_end","room":"Ticket:1","kind":"followup"}"#,
        ),
        (
            "draft_patch",
            r#"{"v":1,"t":"draft_patch","room":"Ticket:1","kind":"followup","draft_id":"d-1","base_rev":1,"prefix":3,"suffix":4,"insert":"hello","private":false}"#,
        ),
        (
            "draft_watch",
            r#"{"v":1,"t":"draft_watch","room":"Ticket:1","kind":"followup","on":true}"#,
        ),
        (
            "draft_take",
            r#"{"v":1,"t":"draft_take","room":"Ticket:1","kind":"followup","draft_id":"d-1"}"#,
        ),
        (
            "draft_request",
            r#"{"v":1,"t":"draft_request","room":"Ticket:1","kind":"followup","draft_id":"d-1"}"#,
        ),
        (
            "draft_handoff",
            r#"{"v":1,"t":"draft_handoff","room":"Ticket:1","kind":"followup","draft_id":"d-1","to_conn":"conn-2"}"#,
        ),
        (
            "draft_image_put",
            r#"{"v":1,"t":"draft_image_put","room":"Ticket:1","kind":"followup","draft_id":"d-1","image_id":"img-1","mime":"image/png","data":"iVBORw0KGgo="}"#,
        ),
        (
            "draft_image_get",
            r#"{"v":1,"t":"draft_image_get","room":"Ticket:1","kind":"followup","draft_id":"d-1","image_id":"img-1"}"#,
        ),
        ("watch", r#"{"v":1,"t":"watch","rooms":["Ticket:1"]}"#),
        (
            "compose",
            r#"{"v":1,"t":"compose","room":"Ticket:1","kind":"followup"}"#,
        ),
        (
            "world_move",
            r#"{"v":1,"t":"world_move","x":1.5,"y":1.75,"z":-3.25,"yaw":0.75,"emote":"wave"}"#,
        ),
        (
            "world_game",
            r#"{"v":1,"t":"world_game","m":"0a1b","k":"answer","a":[2,-7]}"#,
        ),
    ];
    // Compile-time exhaustiveness check: adding a variant to `ClientMsg` fails here.
    let _exhaustive = |m: &ClientMsg| match m {
        ClientMsg::Sub { .. }
        | ClientMsg::Unsub { .. }
        | ClientMsg::Ping {}
        | ClientMsg::Activity { .. }
        | ClientMsg::Lock { .. }
        | ClientMsg::Unlock { .. }
        | ClientMsg::Draft { .. }
        | ClientMsg::DraftPatch { .. }
        | ClientMsg::DraftEnd { .. }
        | ClientMsg::DraftWatch { .. }
        | ClientMsg::DraftTake { .. }
        | ClientMsg::DraftRequest { .. }
        | ClientMsg::DraftHandoff { .. }
        | ClientMsg::DraftImagePut { .. }
        | ClientMsg::DraftImageGet { .. }
        | ClientMsg::Watch { .. }
        | ClientMsg::Compose { .. }
        | ClientMsg::WorldMove { .. }
        | ClientMsg::WorldGame { .. } => (),
    };
    for (_, raw) in &frames {
        match protocol::decode(raw) {
            Decoded::Ok(env) => _exhaustive(&env.msg),
            Decoded::Err(code, msg, _) => panic!("failed to decode {raw}: {code:?} {msg}"),
        }
    }
    frames
}

#[test]
fn shared_constants_match_across_rust_php_and_ts() {
    assert_eq!(
        usize::from(protocol::VERSION),
        extract_const(PROTOCOL_TS, "export const VERSION ="),
        "protocol VERSION mismatch between Rust and TS"
    );
    assert_eq!(
        usize::from(ByeReason::Revoked.close_code()),
        extract_const(PROTOCOL_TS, "export const CLOSE_REVOKED ="),
        "CLOSE_REVOKED mismatch between Rust and TS"
    );
    assert_eq!(
        events::MAX_EVENTS_PER_BATCH,
        extract_const(EVENTS_PHP, "private const MAX_PER_MESSAGE ="),
        "MAX_EVENTS_PER_BATCH / Events::MAX_PER_MESSAGE mismatch between Rust and PHP"
    );
    assert_eq!(
        events::MAX_RECIPIENTS,
        extract_const(EVENTS_PHP, "private const MAX_RECIPIENTS ="),
        "MAX_RECIPIENTS mismatch between Rust and PHP"
    );
    assert_eq!(
        drafts::MAX_HTML,
        extract_const(DRAFTS_TS, "export const MAX_HTML ="),
        "MAX_HTML mismatch between Rust and TS"
    );
}

#[test]
fn enums_and_message_tags_match_between_rust_and_ts() {
    let rust_error_codes: BTreeSet<String> = {
        use ErrorCode::*;
        let _all = |c: ErrorCode| match c {
            BadRequest | UnsupportedVersion | Forbidden | RateLimited | TooManyRooms
            | TooManyDrafts | Locked | TooLarge | Internal => (),
        };
        [
            BadRequest,
            UnsupportedVersion,
            Forbidden,
            RateLimited,
            TooManyRooms,
            TooManyDrafts,
            Locked,
            TooLarge,
            Internal,
        ]
        .into_iter()
        .map(|c| {
            _all(c);
            c.as_str().to_string()
        })
        .collect()
    };
    assert_eq!(
        rust_error_codes,
        ts_string_union(PROTOCOL_TS, "ErrorCode"),
        "ErrorCode mismatch between server/src/protocol.rs and client/src/protocol.ts"
    );

    let rust_bye_reasons: BTreeSet<String> = {
        use ByeReason::*;
        let _all = |r: ByeReason| match r {
            Revoked | Shutdown | Policy | Slow | Idle => (),
        };
        [Revoked, Shutdown, Policy, Slow, Idle]
            .into_iter()
            .map(|r| {
                _all(r);
                r.label().to_string()
            })
            .collect()
    };
    assert_eq!(
        rust_bye_reasons,
        ts_string_union(PROTOCOL_TS, "ByeReason"),
        "ByeReason mismatch between server/src/protocol.rs and client/src/protocol.ts"
    );

    let rust_scopes: BTreeSet<String> = Scope::ALL
        .into_iter()
        .map(|s| {
            serde_json::to_value(s)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(
        rust_scopes,
        ts_string_union(PROTOCOL_TS, "LockScope"),
        "LockScope mismatch between server/src/locks.rs and client/src/protocol.ts"
    );

    let rust_draft_kinds: BTreeSet<String> = Kind::ALL
        .into_iter()
        .map(|k| {
            serde_json::to_value(k)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(
        rust_draft_kinds,
        ts_string_union(PROTOCOL_TS, "DraftKind"),
        "DraftKind mismatch between server/src/drafts/mod.rs and client/src/protocol.ts"
    );

    assert_eq!(
        protocol::WORLD_GAME_KINDS
            .into_iter()
            .map(String::from)
            .collect::<BTreeSet<_>>(),
        ts_string_union(PROTOCOL_TS, "WorldGameKind"),
        "WorldGameKind mismatch between server/src/protocol.rs and client/src/protocol.ts"
    );

    let rust_server_tags: BTreeSet<String> = all_server_messages()
        .iter()
        .map(|m| {
            let v: serde_json::Value = serde_json::from_str(&protocol::encode(m, None)).unwrap();
            v["t"].as_str().unwrap().to_string()
        })
        .collect();
    assert_eq!(
        rust_server_tags,
        ts_tagged_union_tags(PROTOCOL_TS, "ServerMsg"),
        "ServerMsg `t` tags mismatch between server/src/protocol.rs and client/src/protocol.ts"
    );

    let rust_client_tags: BTreeSet<String> = all_client_frames()
        .into_iter()
        .map(|(tag, _)| tag.to_string())
        .collect();
    assert_eq!(
        rust_client_tags,
        ts_tagged_union_tags(PROTOCOL_TS, "ClientMsg"),
        "ClientMsg `t` tags mismatch between server/src/protocol.rs and client/src/protocol.ts"
    );
}

#[test]
fn wire_format_roundtrip_rust_and_ts() {
    let encoded: Vec<String> = all_server_messages()
        .iter()
        .enumerate()
        .map(|(i, m)| protocol::encode(m, (i % 2 == 0).then_some(i as u32 + 1)))
        .collect();

    // Every Rust-serialized ServerMsg frame is valid JSON with v == VERSION and a `t` tag.
    for frame in &encoded {
        let v: serde_json::Value = serde_json::from_str(frame).unwrap();
        assert_eq!(v["v"], protocol::VERSION);
        assert!(v["t"].as_str().is_some(), "missing `t` in {frame}");
    }

    // Every ClientMsg sample decodes cleanly in Rust.
    let client_frames = all_client_frames();
    assert_eq!(client_frames.len(), 19);

    // Pipe Rust-serialized ServerMsg frames through the real TypeScript `parse()` in Node.
    let node_ok = Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    if !node_ok {
        return eprintln!("node not found: TS wire roundtrip skipped");
    }

    let client_dir = format!("{}/../client", env!("CARGO_MANIFEST_DIR"));
    let script = r#"
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse, VERSION } from "./src/protocol.ts";

const lines = readFileSync(0, "utf8").trim().split("\n");
assert.ok(lines.length >= 16, `expected >= 16 frames, got ${lines.length}`);
for (const line of lines) {
  const raw = JSON.parse(line);
  const parsed = parse(line);
  assert.ok(parsed, `parse() rejected Rust frame: ${line}`);
  assert.equal(parsed.v, VERSION);
  assert.equal(parsed.t, raw.t);
  assert.deepEqual(parsed, raw);
}
"#;
    let mut child = Command::new("node")
        .current_dir(&client_dir)
        .args([
            "--experimental-strip-types",
            "--no-warnings",
            "--input-type=module",
            "-e",
            script,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn node");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(encoded.join("\n").as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "TS parse() failed on Rust-serialized ServerMsg frames:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}
