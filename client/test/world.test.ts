import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";

import { DOT_CLICK_COUNT, DOT_CLICK_WINDOW_MS, installEasterEgg, isEditableTarget, KONAMI_SEQUENCE, worldUrl } from "../src/easteregg.ts";
import { SharedHub } from "../src/shared-hub.ts";
import { FRAG_SRC, MAX_LIGHTS } from "../src/world/engine.ts";
import { worldLabels } from "../src/world/i18n.ts";
import { resolveWorldAction } from "../src/world/input.ts";
import { ARENAS, buildWorldScene, chairPositions, EYE_HEIGHT, moveWithCollisions, pickInteractable, priorityAccent, wingAt, WORLD_COORD_LIMIT } from "../src/world/layout.ts";
import { EMOTE_DURATION_MS, MOVE_KEEPALIVE_MS, MOVE_SEND_INTERVAL_MS, WORLD_ROOM, WorldNetwork, type WorldNetStatus } from "../src/world/network.ts";
import { parseWorldPayload, sanitizeSameOriginUrl } from "../src/world/types.ts";
import { page } from "./dom.ts";

// --- Helpers ---------------------------------------------------------------------------

function dispatchKey(win: Window, target: EventTarget, key: string, opts: { ctrlKey?: boolean } = {}): void {
  const ev = new (win as any).Event("keydown", { bubbles: true });
  Object.assign(ev, { key, ctrlKey: !!opts.ctrlKey, metaKey: false, altKey: false });
  target.dispatchEvent(ev);
}

class FakeWorldWs {
  static all: FakeWorldWs[] = [];
  readyState = 1;
  sent: any[] = [];
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  closed = false;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeWorldWs.all.push(this);
  }
  send(raw: string): void {
    this.sent.push(JSON.parse(raw));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  receive(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...msg }) });
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

// --- 1. Hidden easter-egg trigger (Konami Code & 7 rapid clicks) -----------------------

test("easteregg: Konami code opens world.php in central interface (case-insensitive & prefix overlap)", () => {
  const { window, document } = page("<!doctype html><html lang='fr'><body><main id='app'></main></body></html>");
  const navigated: string[] = [];
  const stop = installEasterEgg({
    doc: document,
    win: window,
    rootDoc: "/glpi/",
    isCentral: () => true,
    delayMs: 0,
    navigate: (url) => navigated.push(url),
  });

  // Extra leading ArrowUp verifies prefix-overlap recovery
  const seq = ["ArrowUp", "ArrowUp", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowLeft", "ArrowRight", "B", "A"];
  for (const key of seq) {
    dispatchKey(window, document.body, key);
  }

  assert.deepEqual(navigated, ["/glpi/plugins/realtime/front/world.php"]);
  const toast = document.querySelector(".glpi-rt-portal-toast");
  assert.ok(toast, "portal toast rendered");
  assert.match(toast.textContent ?? "", /portail 3D/i);
  stop();
});

test("easteregg: Konami code is ignored inside INPUT, TEXTAREA, SELECT, contentEditable, or helpdesk", () => {
  const { window, document } = page(
    "<!doctype html><html><body><input id='inp'><textarea id='ta'></textarea><select id='sel'></select><div id='ce' contenteditable='true'><span id='ce-child'>hi</span></div></body></html>",
  );
  const navigated: string[] = [];
  let central = true;
  const stop = installEasterEgg({
    doc: document,
    win: window,
    rootDoc: "",
    isCentral: () => central,
    delayMs: 0,
    navigate: (url) => navigated.push(url),
  });

  for (const selector of ["#inp", "#ta", "#sel", "#ce", "#ce-child"]) {
    const el = document.querySelector(selector)!;
    assert.equal(isEditableTarget(el), true, `${selector} is editable`);
    for (const key of KONAMI_SEQUENCE) {
      dispatchKey(window, el, key);
    }
  }
  assert.equal(navigated.length, 0, "editable targets never trigger Konami code");

  // Modifier keys ignored
  for (const key of KONAMI_SEQUENCE) {
    dispatchKey(window, document.body, key, { ctrlKey: true });
  }
  assert.equal(navigated.length, 0, "Ctrl-modified keys never trigger Konami code");

  // Helpdesk interface blocked
  central = false;
  for (const key of KONAMI_SEQUENCE) {
    dispatchKey(window, document.body, key);
  }
  assert.equal(navigated.length, 0, "helpdesk interface never triggers Konami code");
  stop();
});

test("easteregg: 7 rapid clicks within 2.5s on .glpi-rt-dot or .glpi-rt-presence .glpi-rt-status triggers", () => {
  for (const markup of [
    "<span class='glpi-rt-dot'></span>",
    "<div class='glpi-rt-presence'><span class='glpi-rt-status is-live'></span></div>",
  ]) {
    const { window, document } = page(`<!doctype html><html><body>${markup}</body></html>`);
    const navigated: string[] = [];
    let clock = 10_000;
    const stop = installEasterEgg({
      doc: document,
      win: window,
      rootDoc: "/sub",
      isCentral: () => true,
      now: () => clock,
      delayMs: 0,
      navigate: (url) => navigated.push(url),
    });

    const dot = document.querySelector("span")!;
    for (let i = 0; i < DOT_CLICK_COUNT - 1; i++) {
      clock += 200;
      dot.dispatchEvent(new (window as any).Event("click", { bubbles: true }));
    }
    assert.equal(navigated.length, 0, "6 clicks are not enough");

    clock += 200;
    dot.dispatchEvent(new (window as any).Event("click", { bubbles: true }));
    assert.deepEqual(navigated, [worldUrl("/sub")]);
    stop();
  }
});

test("easteregg: slow clicks (>2.5s), unrelated badges, and helpdesk clicks do not trigger", () => {
  const { window, document } = page(
    "<!doctype html><html><body><span class='glpi-rt-dot'></span><span class='badge glpi-rt-status'>Open</span></body></html>",
  );
  const navigated: string[] = [];
  let clock = 1_000;
  let central = true;
  const stop = installEasterEgg({
    doc: document,
    win: window,
    rootDoc: "",
    isCentral: () => central,
    now: () => clock,
    delayMs: 0,
    navigate: (url) => navigated.push(url),
  });

  // Unrelated status badge outside .glpi-rt-presence
  const badge = document.querySelector(".badge")!;
  for (let i = 0; i < 10; i++) {
    clock += 50;
    badge.dispatchEvent(new (window as any).Event("click", { bubbles: true }));
  }
  assert.equal(navigated.length, 0);

  // Too slow: spacing 600ms means at most 5 clicks fit inside 2500ms window
  const dot = document.querySelector(".glpi-rt-dot")!;
  for (let i = 0; i < 10; i++) {
    clock += Math.ceil(DOT_CLICK_WINDOW_MS / 4);
    dot.dispatchEvent(new (window as any).Event("click", { bubbles: true }));
  }
  assert.equal(navigated.length, 0);

  // Helpdesk rapid clicks blocked
  central = false;
  for (let i = 0; i < 10; i++) {
    clock += 50;
    dot.dispatchEvent(new (window as any).Event("click", { bubbles: true }));
  }
  assert.equal(navigated.length, 0);
  stop();
});

// --- 2. Payload validation & procedural 3D scene layout --------------------------------

test("world payload parser sanitizes unsafe URLs, bounds counts, and handles empty DB", () => {
  assert.equal(sanitizeSameOriginUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeSameOriginUrl("//evil.example/x"), "");
  assert.equal(sanitizeSameOriginUrl("https://evil.example/x"), "");
  assert.equal(sanitizeSameOriginUrl("/front/ticket.form.php?id=42"), "/front/ticket.form.php?id=42");

  const empty = parseWorldPayload(null);
  assert.equal(empty.tickets.length, 0);
  assert.equal(empty.assets.length, 0);
  assert.equal(empty.ws_path, "/ws");

  const emptyScene = buildWorldScene(empty);
  assert.equal(emptyScene.rooms.length, 6);
  assert.ok(emptyScene.colliders.length > 15, "walls and furniture have colliders");
  assert.ok(emptyScene.interactables.some((i) => i.id === "easter_coffee"), "coffee machine present");
  assert.ok(emptyScene.interactables.some((i) => i.id === "easter_printer"), "2nd floor printer present");
  assert.ok(emptyScene.interactables.some((i) => i.wing === "hub"), "standby hub monitor present");
  assert.ok(emptyScene.interactables.some((i) => i.wing === "datacenter"), "standby datacenter racks present");
});

test("world scene populates all 4 themed wings from full GLPI payload within server bounds", () => {
  const payload = parseWorldPayload({
    user: { id: 7, name: "Alice", initials: "AL", color: "#0284c7" },
    ws_path: "/ws",
    root_doc: "/glpi",
    stats: { open_tickets: 19, urgent_tickets: 3, unassigned_tickets: 4, computers: 18, network: 4, printers: 2, changes: 5, problems: 3, projects: 4 },
    tickets: Array.from({ length: 20 }, (_, i) => ({
      id: 100 + i,
      name: `Ticket ${i + 1}`,
      status: i === 15 ? 5 : 2,
      status_label: i === 15 ? "Solved" : "Assigned",
      priority: i < 2 ? 5 : 3,
      priority_label: i < 2 ? "Very high" : "Medium",
      urgency: 3,
      unassigned: i === 0,
      date_mod: "2026-12-08 22:00:00",
      url: i === 3 ? "javascript:alert(1)" : `/glpi/front/ticket.form.php?id=${100 + i}`,
    })),
    assets: Array.from({ length: 30 }, (_, i) => ({
      itemtype: (["Computer", "NetworkEquipment", "Printer", "Monitor", "Phone"] as const)[i % 5],
      id: 200 + i,
      name: `SRV-PROD-${i + 1}`,
      serial: `SN-${1000 + i}`,
      comment: "Rack A",
      url: `/glpi/front/computer.form.php?id=${200 + i}`,
    })),
    changes: Array.from({ length: 10 }, (_, i) => ({
      id: 300 + i,
      name: `Upgrade Valkey ${i + 1}`,
      status: 2,
      priority: 4,
      url: `/glpi/front/change.form.php?id=${300 + i}`,
    })),
    problems: Array.from({ length: 10 }, (_, i) => ({
      id: 400 + i,
      name: `Intermittent Latency ${i + 1}`,
      status: 2,
      priority: 5,
      url: `/glpi/front/problem.form.php?id=${400 + i}`,
    })),
    projects: Array.from({ length: 10 }, (_, i) => ({
      id: 500 + i,
      name: `GLPI 12 Migration ${i + 1}`,
      percent_done: i * 15,
      url: `/glpi/front/project.form.php?id=${500 + i}`,
    })),
  });

  // Strict server-side cap mirroring
  assert.equal(payload.tickets.length, 16);
  assert.equal(payload.assets.length, 24);
  assert.equal(payload.changes.length, 8);
  assert.equal(payload.problems.length, 8);
  assert.equal(payload.projects.length, 8);
  assert.equal(payload.tickets[3]!.url, "", "unsafe javascript: URL stripped");
  assert.equal(payload.projects[7]!.percent_done, 100, "percent_done clamped to 100");

  const scene = buildWorldScene(payload);
  assert.equal(scene.interactables.filter((i) => i.kind === "ticket").length, 16);
  assert.equal(scene.interactables.filter((i) => i.kind === "asset").length, 24);
  assert.equal(scene.interactables.filter((i) => i.kind === "change").length, 8);
  assert.equal(scene.interactables.filter((i) => i.kind === "problem").length, 8);
  assert.equal(scene.interactables.filter((i) => i.kind === "project").length, 8);

  // Every box & interactable sits comfortably inside Rust's [-64, 64] bounds
  for (const item of scene.interactables) {
    assert.ok(Math.abs(item.center[0]) <= WORLD_COORD_LIMIT);
    assert.ok(Math.abs(item.center[2]) <= WORLD_COORD_LIMIT);
  }
  assert.equal(priorityAccent(5, 2).urgent, true);
  assert.equal(priorityAccent(5, 5).urgent, false, "solved tickets are calm emerald");

  // Wing identification & bilingual labels
  assert.equal(wingAt(scene, 0, 5), "hub");
  assert.equal(wingAt(scene, 0, -20), "datacenter");
  assert.equal(wingAt(scene, -20, 0), "warroom");
  assert.equal(wingAt(scene, 20, 0), "projects");
  assert.equal(wingAt(scene, 0, 16), "break");
  assert.equal(worldLabels("fr_FR").soloMode, "Mode solo");
  assert.equal(worldLabels("en_GB").soloMode, "Solo mode");
});

// --- 3. Wall collision, portal navigation, ray picking & bounds clamping ---------------

test("collision detection blocks walls/furniture, slides diagonally, and opens wing portals", () => {
  const scene = buildWorldScene(parseWorldPayload(null));

  // North hub wall at x = -7, z = -11 blocks walking straight through (even with a big 2m step: no tunneling!)
  const blocked = moveWithCollisions(-7, -10.2, 0, -2.0, scene.colliders, scene.bounds);
  assert.ok(blocked.z > -10.8, `solid wall blocks Z motion (got z=${blocked.z})`);

  // Diagonal movement against North wall slides cleanly along X while held on Hub side of wall
  const slid = moveWithCollisions(-7, -10.2, 0.5, -2.0, scene.colliders, scene.bounds);
  assert.ok(Math.abs(slid.x - -6.5) < 1e-6, "slides along X while blocked on Z");
  assert.ok(slid.z > -10.8, "stays on Hub side of North wall");

  // Open North portal at x = 0 walks right into Datacenter Wing
  const enteredDc = moveWithCollisions(0, -10.2, 0, -2.0, scene.colliders, scene.bounds);
  assert.ok(Math.abs(enteredDc.z - -12.2) < 1e-6);
  assert.equal(wingAt(scene, enteredDc.x, enteredDc.z), "datacenter");

  // Central desk at (0, -0.6, d=1.9 -> maxZ=0.35) blocks walking through it
  const hitDesk = moveWithCollisions(0, 1.0, 0, -1.2, scene.colliders, scene.bounds);
  assert.ok(hitDesk.z > 0.35, `desk collider stops movement (got z=${hitDesk.z})`);

  // Bounds clamp protects extreme/NaN values
  const clamped = moveWithCollisions(0, 0, 9999, -9999, [], scene.bounds);
  assert.ok(clamped.x <= scene.bounds.maxX && clamped.z >= scene.bounds.minZ);
  const nanSafe = moveWithCollisions(NaN, NaN, 1, 1, [], scene.bounds);
  assert.equal(nanSafe.x, 0);
  assert.equal(nanSafe.z, 0);
});

test("ray picker targets interactables ahead and ignores objects behind camera", () => {
  const payload = parseWorldPayload({
    tickets: [{ id: 42, name: "Printer on fire", status: 2, status_label: "New", priority: 5, priority_label: "Very high", urgency: 5, unassigned: true, date_mod: "", url: "/front/ticket.form.php?id=42" }],
  });
  const scene = buildWorldScene(payload);
  const ticket = scene.interactables.find((i) => i.kind === "ticket")!;
  const [tx, ty, tz] = ticket.center;

  // Stand 2.5m south of ticket looking straight North (-Z)
  const hit = pickInteractable([tx, ty, tz + 2.5], 0, 0, scene.interactables);
  assert.equal(hit?.id, ticket.id);

  // Turn around (looking South +Z): should not pick ticket behind us
  const miss = pickInteractable([tx, ty, tz + 2.5], Math.PI, 0, scene.interactables);
  assert.notEqual(miss?.id, ticket.id);
});

// --- 4. Multiplayer World:0 sync, interpolation, cleanup & solo fail-open --------------

test("WorldNetwork subscribes to World:0, throttles world_move, interpolates peers, and cleans up disconnects", () => {
  FakeWorldWs.all = [];
  let clock = 1_000;
  const statuses: [WorldNetStatus, number][] = [];
  const joins: string[] = [];

  const net = new WorldNetwork({
    url: "wss://glpi.test/ws",
    selfUserId: 1,
    WebSocket: FakeWorldWs as unknown as typeof WebSocket,
    now: () => clock,
    onStatus: (s, n) => statuses.push([s, n]),
    onPeerJoin: (name) => joins.push(name),
  });
  net.connect();
  const ws = FakeWorldWs.all[0]!;
  assert.equal(net.currentStatus, "connecting");

  // Server greets -> client subscribes to World:0
  ws.receive({ t: "hello", conn: "c-self", user: { id: 1, name: "Alice" }, ping_interval: 30 });
  assert.deepEqual(ws.sent.map((m) => [m.t, m.room]), [["sub", WORLD_ROOM]]);
  ws.receive({ t: "subscribed", room: WORLD_ROOM });
  assert.equal(net.currentStatus, "live");

  // Throttled world_move: first sends, immediate second within 66ms is skipped, next after 70ms sends
  ws.sent.length = 0;
  assert.equal(net.sendMove(1.25, EYE_HEIGHT, -3.5, 0.5), true);
  clock += 20;
  assert.equal(net.sendMove(1.5, EYE_HEIGHT, -3.5, 0.5), false, "throttled inside 66ms");
  clock += MOVE_SEND_INTERVAL_MS;
  assert.equal(net.sendMove(2.0, EYE_HEIGHT, -3.5, 0.5), true);
  // Stationary skips until keepalive
  clock += 500;
  assert.equal(net.sendMove(2.0, EYE_HEIGHT, -3.5, 0.5), false);
  clock += MOVE_KEEPALIVE_MS;
  assert.equal(net.sendMove(2.0, EYE_HEIGHT, -3.5, 0.5), true, "keepalive refreshes stationary avatar");
  // Emote sends immediately and clamps out-of-bounds coords safely
  assert.equal(net.sendMove(999, 50, -999, 1.0, "coffee"), true);
  const emoteMsg = ws.sent[ws.sent.length - 1];
  assert.equal(emoteMsg.t, "world_move");
  assert.equal(emoteMsg.emote, "coffee");
  assert.equal(emoteMsg.x, 60);
  assert.equal(emoteMsg.y, 16);
  assert.equal(emoteMsg.z, -60);

  // Incoming world_peer from Bob + ignore echo of own conn
  ws.receive({ t: "world_peer", conn: "c-self", user: { id: 1, name: "Alice" }, x: 0, y: 1.65, z: 0, yaw: 0 });
  assert.equal(net.snapshotPeers().length, 0, "ignores own connection");

  ws.receive({
    t: "world_peer",
    conn: "c-bob",
    user: { id: 2, name: "Bob", avatar: { picture: "", initials: "BO", color: "#10b981", fg: "#ffffff" } },
    x: 0,
    y: 1.65,
    z: 0,
    yaw: Math.PI - 0.1,
    emote: "wave",
  });
  ws.receive({
    t: "world_peer",
    conn: "c-bob",
    user: { id: 2, name: "Bob" },
    x: 4,
    y: 1.65,
    z: -4,
    yaw: -Math.PI + 0.1,
  });

  // Step interpolates smoothly (and wraps yaw via shortest arc across ±PI)
  const mid = net.step(0.05);
  assert.equal(mid.length, 1);
  assert.ok(mid[0]!.x > 0 && mid[0]!.x < 4, "X interpolated toward target");
  assert.ok(Math.abs(mid[0]!.yaw) > 2.8, "yaw interpolated across ±PI shortest arc");
  assert.equal(mid[0]!.emote, "wave");

  // Emote expires cleanly
  clock += EMOTE_DURATION_MS + 100;
  const expired = net.step(0.05);
  assert.equal(expired[0]!.emote, undefined, "emote cleared after duration");

  // Presence notifies Bob joined, then Bob leaves -> immediate peer cleanup
  ws.receive({
    t: "presence",
    room: WORLD_ROOM,
    users: [
      { id: 1, name: "Alice", since: 1, active: true },
      { id: 2, name: "Bob", since: 2, active: true },
    ],
  });
  assert.deepEqual(joins, ["Bob"]);
  assert.equal(net.technicianCount, 2);

  ws.receive({ t: "presence", room: WORLD_ROOM, users: [{ id: 1, name: "Alice", since: 1, active: true }] });
  assert.equal(net.snapshotPeers().length, 0, "departed peer removed on presence update");
  assert.equal(net.technicianCount, 1);

  net.dispose();
  assert.equal(ws.closed, true);
  assert.ok(statuses.some(([s]) => s === "live"));
});

test("WorldNetwork fails open to solo mode on unavailable WS, forbidden grant, or older server error", () => {
  // 1. Throwing WebSocket constructor -> solo mode
  const broken = new WorldNetwork({
    url: "wss://glpi.test/ws",
    selfUserId: 1,
    WebSocket: class {
      constructor() {
        throw new Error("blocked by CSP");
      }
    } as unknown as typeof WebSocket,
  });
  broken.connect();
  assert.equal(broken.currentStatus, "solo");
  assert.equal(broken.sendMove(0, 1.65, 0, 0), false);

  // 2. Server refuses World:0 subscription -> solo mode
  FakeWorldWs.all = [];
  const forbidden = new WorldNetwork({
    url: "wss://glpi.test/ws",
    selfUserId: 1,
    WebSocket: FakeWorldWs as unknown as typeof WebSocket,
  });
  forbidden.connect();
  const ws1 = FakeWorldWs.all[0]!;
  ws1.receive({ t: "hello", conn: "c1", user: { id: 1, name: "Alice" }, ping_interval: 30 });
  const subId = ws1.sent[0].id;
  ws1.receive({ t: "error", id: subId, code: "forbidden", message: "no grant" });
  assert.equal(forbidden.currentStatus, "solo");
  assert.equal(forbidden.sendMove(1, 1.65, 1, 0), false);

  // 3. Older server accepts sub but rejects world_move with bad_request -> stops sending moves without crashing
  FakeWorldWs.all = [];
  const legacy = new WorldNetwork({
    url: "wss://glpi.test/ws",
    selfUserId: 1,
    WebSocket: FakeWorldWs as unknown as typeof WebSocket,
  });
  legacy.connect();
  const ws2 = FakeWorldWs.all[0]!;
  ws2.receive({ t: "hello", conn: "c2", user: { id: 1, name: "Alice" }, ping_interval: 30 });
  ws2.receive({ t: "subscribed", room: WORLD_ROOM });
  assert.equal(legacy.sendMove(1, 1.65, 1, 0, undefined, true), true);
  ws2.receive({ t: "error", code: "bad_request", message: "unknown variant world_move" });
  assert.equal(legacy.sendMove(2, 1.65, 2, 0, undefined, true), false, "stops sending world_move after rejection");

  // 4. Socket drop clears peers & degrades to solo
  ws2.drop();
  assert.equal(legacy.currentStatus, "solo");
  assert.equal(legacy.snapshotPeers().length, 0);
});

test("SharedHub forwards world_move only from World:0 subscribers and fans out world_peer to World:0 ports", () => {
  const upstreamSent: any[] = [];
  let upstream: { send: (d: string) => void; close: () => void; onmessage: any; onclose: any } | null = null;
  const hub = new SharedHub((_url) => {
    upstream = {
      send: (d) => upstreamSent.push(JSON.parse(d)),
      close: () => {},
      onmessage: null,
      onclose: null,
    };
    return upstream;
  });

  const p1Msgs: any[] = [];
  const p2Msgs: any[] = [];
  const id1 = hub.attach({ postMessage: (m) => p1Msgs.push(m) });
  const id2 = hub.attach({ postMessage: (m) => p2Msgs.push(m) });
  hub.fromPort(id1, { type: "open", url: "wss://glpi.test/ws" });
  hub.fromPort(id2, { type: "open", url: "wss://glpi.test/ws" });
  upstream!.onmessage({ data: JSON.stringify({ v: 1, t: "hello", conn: "u1", user: { id: 1, name: "Alice" }, ping_interval: 30 }) });

  // Only port 1 subscribes to World:0
  hub.fromPort(id1, { type: "send", text: JSON.stringify({ v: 1, id: 1, t: "sub", room: WORLD_ROOM }) });
  upstreamSent.length = 0;

  // Port 2 (not subscribed to World:0) cannot send world_move
  hub.fromPort(id2, { type: "send", text: JSON.stringify({ v: 1, id: 2, t: "world_move", x: 1, y: 1.65, z: 2, yaw: 0 }) });
  assert.equal(upstreamSent.length, 0);

  // Port 1 (subscribed to World:0) forwards world_move
  hub.fromPort(id1, { type: "send", text: JSON.stringify({ v: 1, id: 3, t: "world_move", x: 1, y: 1.65, z: 2, yaw: 0.4, emote: "wave" }) });
  assert.equal(upstreamSent.length, 1);
  assert.equal(upstreamSent[0].t, "world_move");

  // Incoming world_peer delivered only to port 1
  p1Msgs.length = 0;
  p2Msgs.length = 0;
  upstream!.onmessage({
    data: JSON.stringify({ v: 1, t: "world_peer", conn: "c-bob", user: { id: 2, name: "Bob" }, x: 3, y: 1.65, z: 4, yaw: 1 }),
  });
  assert.equal(p1Msgs.filter((m) => m.type === "message" && JSON.parse(m.text).t === "world_peer").length, 1);
  assert.equal(p2Msgs.filter((m) => m.type === "message" && JSON.parse(m.text).t === "world_peer").length, 0);

  // Mini-game events follow the same rules: world_game only from World:0 ports...
  upstreamSent.length = 0;
  hub.fromPort(id2, { type: "send", text: JSON.stringify({ v: 1, id: 4, t: "world_game", m: "0a", k: "ready", a: [] }) });
  assert.equal(upstreamSent.length, 0);
  hub.fromPort(id1, { type: "send", text: JSON.stringify({ v: 1, id: 5, t: "world_game", m: "0a", k: "seat", a: [2] }) });
  assert.equal(upstreamSent.length, 1);
  assert.equal(upstreamSent[0].t, "world_game");
  // ...and world_game_peer only to World:0 ports.
  p1Msgs.length = 0;
  p2Msgs.length = 0;
  upstream!.onmessage({
    data: JSON.stringify({ v: 1, t: "world_game_peer", conn: "c-bob", user: { id: 2, name: "Bob" }, m: "0a", k: "seat", a: [1] }),
  });
  assert.equal(p1Msgs.filter((m) => m.type === "message" && JSON.parse(m.text).t === "world_game_peer").length, 1);
  assert.equal(p2Msgs.filter((m) => m.type === "message" && JSON.parse(m.text).t === "world_game_peer").length, 0);
});

test("world controls: AZERTY unshifted digits (1-4), key-repeat suppression, and root z-index above GLPI chrome", () => {
  // French AZERTY top row emits &, é, ", ' without Shift
  assert.deepEqual(resolveWorldAction({ code: "Digit1", key: "&", repeat: false }), { type: "emote", emote: "wave" });
  assert.deepEqual(resolveWorldAction({ code: "Digit2", key: "é", repeat: false }), { type: "emote", emote: "coffee" });
  assert.deepEqual(resolveWorldAction({ code: "Digit3", key: '"', repeat: false }), { type: "emote", emote: "alert" });
  assert.deepEqual(resolveWorldAction({ code: "Digit4", key: "'", repeat: false }), { type: "emote", emote: "celebrate" });
  assert.deepEqual(resolveWorldAction({ code: "Numpad2", key: "2", repeat: false }), { type: "emote", emote: "coffee" });
  assert.deepEqual(resolveWorldAction({ code: "KeyE", key: "e", repeat: false }), { type: "interact" });
  assert.deepEqual(resolveWorldAction({ code: "F2", key: "F2", repeat: false }), { type: "teleport", wing: "datacenter" });
  assert.deepEqual(resolveWorldAction({ code: "KeyH", key: "h", repeat: false }), { type: "toggle_help" });

  // Held-key repeats must never spam tabs or emotes
  assert.equal(resolveWorldAction({ code: "KeyE", key: "e", repeat: true }), null);
  assert.equal(resolveWorldAction({ code: "Digit1", key: "&", repeat: true }), null);
  assert.equal(resolveWorldAction({ code: "KeyH", key: "h", repeat: true }), null);
  assert.equal(resolveWorldAction({ code: "F2", key: "F2", repeat: true }), null);

  // Fullscreen container stacks cleanly above GLPI navbar (1030) and .glpi-rt-bell (1040)
  const css = readFileSync(resolve(import.meta.dirname, "../src/world/world.css"), "utf8");
  const zMatch = css.match(/#glpi-rt-world-root\s*\{[^}]*z-index:\s*(\d+)/s);
  assert.ok(zMatch, "#glpi-rt-world-root declares explicit z-index");
  assert.ok(Number(zMatch[1]) >= 1100, `z-index ${zMatch[1]} sits above GLPI chrome & bell`);
});

// --- 4. Tribunal room and game arenas -------------------------------------------------
function baseScene() {
  return buildWorldScene(parseWorldPayload({ user: { id: 1, name: "A", initials: "A", color: "#0284c7" }, ws_path: "/ws", root_doc: "/glpi" }));
}

test("tribunal room is a wing, reachable from the break corner, with a consent lectern", () => {
  const scene = baseScene();
  assert.equal(wingAt(scene, 0, 26), "tribunal");
  assert.equal(scene.spawns.tribunal.wing, "tribunal");
  assert.equal(wingAt(scene, scene.spawns.tribunal.x, scene.spawns.tribunal.z), "tribunal");
  const through = moveWithCollisions(0, 18, 0, 5, scene.colliders, scene.bounds);
  assert.ok(through.z > 21, "walks through the doorway");
  assert.equal(resolveWorldAction({ code: "F6", key: "F6" })?.type, "teleport");
  assert.equal(worldLabels("en_GB").wings.tribunal, "SLA Tribunal");
  const lectern = scene.interactables.find((i) => i.id === "tribunal-consent");
  assert.ok(lectern);
  const picked = pickInteractable([lectern.center[0], 1.2, lectern.center[2] - 3], Math.PI, 0, scene.interactables);
  assert.equal(picked?.id, "tribunal-consent");
});

test("arenas are sealed, inside world limits, and spawn/chair positions are well spaced", () => {
  const scene = baseScene();
  for (const [id, a] of Object.entries(ARENAS)) {
    for (const v of [a.box.minX, a.box.maxX, a.box.minZ, a.box.maxZ]) assert.ok(Math.abs(v) <= WORLD_COORD_LIMIT, id);
    for (const r of scene.rooms) {
      const overlap = a.box.minX < r.box.maxX && a.box.maxX > r.box.minX && a.box.minZ < r.box.maxZ && a.box.maxZ > r.box.minZ;
      assert.equal(overlap, false, `${id} overlaps ${r.wing}`);
    }
    const pts = Array.from({ length: 8 }, (_, i) => a.spawn(i, 8));
    for (const p of pts) assert.ok(p.x > a.box.minX && p.x < a.box.maxX && p.z > a.box.minZ && p.z < a.box.maxZ, id);
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) assert.ok(Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.z - pts[j]!.z) >= 1, id);
    // Cannot walk in from any side toward the arena centre.
    const cx = (a.box.minX + a.box.maxX) / 2;
    const cz = (a.box.minZ + a.box.maxZ) / 2;
    for (const [sx, sz] of [[a.box.minX - 3, cz], [a.box.maxX + 3, cz], [cx, a.box.minZ - 3], [cx, a.box.maxZ + 3]] as const) {
      const r = moveWithCollisions(sx, sz, cx - sx, cz - sz, scene.colliders, scene.bounds);
      assert.ok(r.x < a.box.minX || r.x > a.box.maxX || r.z < a.box.minZ || r.z > a.box.maxZ, `${id} sealed`);
    }
    // Inside, a player can move and is not clamped by scene bounds.
    const s = a.spawn(0, 4);
    const m = moveWithCollisions(s.x, s.z, 0.5, 0.5, scene.colliders, scene.bounds);
    assert.ok(m.x > s.x || m.z > s.z, `${id} walkable`);
  }
  const boxes = Object.values(ARENAS).map((a) => a.box);
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i]!, b = boxes[j]!;
    assert.equal(a.minX < b.maxX && a.maxX > b.minX && a.minZ < b.maxZ && a.maxZ > b.minZ, false);
  }
  for (const n of [1, 3, 7]) {
    const ch = chairPositions(n);
    assert.equal(ch.length, n);
    const b = ARENAS.chairs.box;
    for (const c of ch) assert.ok(c.x > b.minX && c.x < b.maxX && c.z > b.minZ && c.z < b.maxZ);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) assert.ok(Math.hypot(ch[i]!.x - ch[j]!.x, ch[i]!.z - ch[j]!.z) >= 1.6);
  }
});

test("light count fits the shader: scene lights <= MAX_LIGHTS and the shader loop/arrays use it", () => {
  const scene = baseScene();
  assert.ok(scene.lights.length > 6, "tribunal and arena lights exist");
  assert.ok(scene.lights.length <= MAX_LIGHTS);
  assert.ok(FRAG_SRC.includes(`i < ${MAX_LIGHTS}; i++`), "loop bound equals MAX_LIGHTS");
  for (const u of ["uLightPos", "uLightColor", "uLightParams"]) assert.ok(FRAG_SRC.includes(`${u}[${MAX_LIGHTS}]`), u);
});
