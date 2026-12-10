import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { MAX_HTML } from "../src/drafts.ts";
import {
  CLOSE_REVOKED,
  VERSION,
  parse,
  type ByeReason,
  type ClientMsg,
  type DraftKind,
  type ErrorCode,
  type LockScope,
  type ServerMsg,
  type WorldEmote,
} from "../src/protocol.ts";

const ROOT = resolve(import.meta.dirname, "../..");

const SAMPLE_HOLDER = {
  conn: "conn-1",
  id: 5,
  name: "Alice",
  since: 1_700_000_000,
};

const SERVER_SAMPLES: ServerMsg[] = [
  { v: 1, t: "hello", conn: "conn-1", user: { id: 5, name: "Alice" }, ping_interval: 25, lock_ttl: 30 },
  { v: 1, id: 1, t: "subscribed", room: "Ticket:1" },
  { v: 1, id: 2, t: "unsubscribed", room: "Ticket:1", reason: "forbidden" },
  { v: 1, id: 3, t: "pong" },
  { v: 1, id: 4, t: "error", code: "locked", message: "held" },
  { v: 1, t: "bye", reason: "revoked" },
  { v: 1, t: "presence", room: "Ticket:1", users: [{ id: 5, name: "Alice", since: 1_700_000_000, active: true }] },
  { v: 1, t: "event", room: "Ticket:1", by: { id: 5, name: "Alice" }, kind: "item.update", fields: ["status"] },
  { v: 1, t: "regrant", room: "Ticket:1" },
  { v: 1, id: 5, t: "watching", rooms: ["Ticket:1"] },
  { v: 1, t: "resync" },
  { v: 1, t: "changed", room: "Ticket:1" },
  {
    v: 1,
    t: "draft",
    room: "Ticket:1",
    kind: "followup",
    draft_id: "d-1",
    draft: { writer: SAMPLE_HOLDER, html: "<p>hi</p>", private: false, updated: 1_700_000_001, rev: 1 },
  },
  {
    v: 1,
    t: "draft_info",
    room: "Ticket:1",
    kind: "followup",
    draft_id: "d-1",
    writer: SAMPLE_HOLDER,
    private: false,
    updated: 1_700_000_001,
    away: false,
    rev: 1,
  },
  {
    v: 1,
    t: "draft_request",
    room: "Ticket:1",
    kind: "followup",
    draft_id: "d-1",
    by: { id: 6, name: "Bob", conn: "conn-2" },
  },
  {
    v: 1,
    id: 6,
    t: "draft_image_ok",
    room: "Ticket:1",
    kind: "followup",
    draft_id: "d-1",
    image_id: "img-1",
  },
  {
    v: 1,
    id: 7,
    t: "draft_image",
    room: "Ticket:1",
    kind: "followup",
    draft_id: "d-1",
    image_id: "img-1",
    mime: "image/png",
    data: "iVBORw0KGgo=",
  },
  { v: 1, t: "lock", room: "Ticket:1", scope: "fields", holder: SAMPLE_HOLDER },
  {
    v: 1,
    t: "notification",
    nid: "n-1",
    kind: "assigned",
    room: "Ticket:1",
    by: { id: 5, name: "Alice" },
    alert: true,
  },
  {
    v: 1,
    t: "world_peer",
    conn: "conn-2",
    user: { id: 6, name: "Bob", avatar: { picture: "", initials: "BO", color: "#5a7f9e", fg: "#ffffff" } },
    x: 2.5,
    y: 1.6,
    z: -4.25,
    yaw: 1.2,
    emote: "wave",
  },
  {
    v: 1,
    t: "world_game_peer",
    conn: "conn-2",
    user: { id: 6, name: "Bob" },
    m: "0a1b",
    k: "answer",
    a: [2, -7],
  },
];

const CLIENT_SAMPLES: ClientMsg[] = [
  { t: "sub", room: "Ticket:1" },
  { t: "unsub", room: "Ticket:1" },
  { t: "ping" },
  { t: "activity", active: true },
  { t: "lock", room: "Ticket:1", force: false, scope: "fields", reason: "solution" },
  { t: "unlock", room: "Ticket:1", scope: "fields" },
  { t: "compose", room: "Ticket:1", kind: "followup" },
  { t: "watch", rooms: ["Ticket:1"] },
  { t: "draft", room: "Ticket:1", kind: "followup", draft_id: "d-1", html: "<p>hi</p>", private: false },
  { t: "draft_patch", room: "Ticket:1", kind: "followup", draft_id: "d-1", base_rev: 1, prefix: 3, suffix: 4, insert: "hello", private: false },
  { t: "draft_end", room: "Ticket:1", kind: "followup", draft_id: "d-1" },
  { t: "draft_watch", room: "Ticket:1", kind: "followup", draft_id: "d-1", on: true },
  { t: "draft_take", room: "Ticket:1", kind: "followup", draft_id: "d-1" },
  { t: "draft_request", room: "Ticket:1", kind: "followup", draft_id: "d-1" },
  { t: "draft_handoff", room: "Ticket:1", kind: "followup", draft_id: "d-1", to_conn: "conn-2" },
  {
    t: "draft_image_put",
    room: "Ticket:1",
    kind: "followup",
    draft_id: "d-1",
    image_id: "img-1",
    mime: "image/png",
    data: "iVBORw0KGgo=",
  },
  { t: "draft_image_get", room: "Ticket:1", kind: "followup", draft_id: "d-1", image_id: "img-1" },
  { t: "world_move", x: 1.25, y: 1.6, z: -3.5, yaw: 0.75, emote: "coffee" },
  { t: "world_game", m: "0a1b", k: "seat", a: [3] },
];

/** Exhaustive compile-time check: adding a ServerMsg variant fails tsc until handled here. */
function tagOfServer(m: ServerMsg): ServerMsg["t"] {
  switch (m.t) {
    case "hello":
    case "subscribed":
    case "unsubscribed":
    case "pong":
    case "error":
    case "bye":
    case "presence":
    case "event":
    case "regrant":
    case "watching":
    case "resync":
    case "changed":
    case "draft":
    case "draft_info":
    case "draft_request":
    case "draft_image_ok":
    case "draft_image":
    case "lock":
    case "notification":
    case "world_peer":
    case "world_game_peer":
      return m.t;
    default: {
      const _exhaustive: never = m;
      return _exhaustive;
    }
  }
}

/** Exhaustive compile-time check: adding a ClientMsg variant fails tsc until handled here. */
function tagOfClient(m: ClientMsg): ClientMsg["t"] {
  switch (m.t) {
    case "sub":
    case "unsub":
    case "ping":
    case "activity":
    case "lock":
    case "unlock":
    case "compose":
    case "watch":
    case "draft":
    case "draft_patch":
    case "draft_end":
    case "draft_watch":
    case "draft_take":
    case "draft_request":
    case "draft_handoff":
    case "draft_image_put":
    case "draft_image_get":
    case "world_move":
    case "world_game":
      return m.t;
    default: {
      const _exhaustive: never = m;
      return _exhaustive;
    }
  }
}

test("every ServerMsg variant roundtrips through parse()", () => {
  const seen = new Set<string>();
  for (const sample of SERVER_SAMPLES) {
    const tag = tagOfServer(sample);
    seen.add(tag);
    const parsed = parse(JSON.stringify(sample));
    assert.deepEqual(parsed, sample, `roundtrip failed for ${tag}`);
  }
  assert.equal(seen.size, SERVER_SAMPLES.length, "duplicate ServerMsg sample");
});

test("every ClientMsg variant is covered", () => {
  const seen = new Set(CLIENT_SAMPLES.map((m) => tagOfClient(m)));
  assert.equal(seen.size, CLIENT_SAMPLES.length, "duplicate ClientMsg sample");
});

test("shared protocol constants match Rust", () => {
  const protoRs = readFileSync(resolve(ROOT, "server/src/protocol.rs"), "utf8");
  const draftsRs = readFileSync(resolve(ROOT, "server/src/drafts/mod.rs"), "utf8");

  const verMatch = protoRs.match(/pub const VERSION:\s*u8\s*=\s*(\d+);/);
  assert.ok(verMatch, "VERSION found in server/src/protocol.rs");
  assert.equal(VERSION, Number(verMatch[1]));

  const revokedMatch = protoRs.match(/Self::Revoked\s*=>\s*(\d+),/);
  assert.ok(revokedMatch, "Revoked close code found in server/src/protocol.rs");
  assert.equal(CLOSE_REVOKED, Number(revokedMatch[1]));

  const maxHtmlMatch = draftsRs.match(/pub const MAX_HTML:\s*usize\s*=\s*(\d+)\s*\*\s*(\d+);/);
  assert.ok(maxHtmlMatch, "MAX_HTML found in server/src/drafts/mod.rs");
  assert.equal(MAX_HTML, Number(maxHtmlMatch[1]) * Number(maxHtmlMatch[2]));
});

test("ErrorCode, ByeReason, LockScope, DraftKind unions are exhaustive", () => {
  const errorCodes: Record<ErrorCode, true> = {
    bad_request: true,
    unsupported_version: true,
    forbidden: true,
    rate_limited: true,
    too_many_rooms: true,
    too_many_drafts: true,
    locked: true,
    too_large: true,
    internal: true,
  };
  const byeReasons: Record<ByeReason, true> = {
    revoked: true,
    shutdown: true,
    policy: true,
    slow: true,
    idle: true,
  };
  const scopes: Record<LockScope, true> = { fields: true, solution: true };
  const kinds: Record<DraftKind, true> = { followup: true, task: true, solution: true };
  const emotes: Record<WorldEmote, true> = { wave: true, coffee: true, alert: true, celebrate: true };

  assert.equal(Object.keys(errorCodes).length, 9);
  assert.equal(Object.keys(byeReasons).length, 5);
  assert.equal(Object.keys(scopes).length, 2);
  assert.equal(Object.keys(kinds).length, 3);
  assert.equal(Object.keys(emotes).length, 4);
});
