import assert from "node:assert/strict";
import { test } from "node:test";
import { InboxController } from "../src/bell.ts";
import type { InboxApi, InboxItem, InboxList } from "../src/inbox.ts";
import { CHIME_COOLDOWN_MS, TabCoordinator } from "../src/tabs.ts";
import { event, page } from "./dom.ts";

/** In-memory BroadcastChannel hub shared between simulated tabs in one browser. */
function channelHub() {
  const peers = new Set<{ listeners: Set<(e: { data: unknown }) => void>; closed: boolean }>();
  return () => {
    const peer = { listeners: new Set<(e: { data: unknown }) => void>(), closed: false };
    peers.add(peer);
    return {
      postMessage(msg: unknown) {
        if (peer.closed) return;
        const copy = structuredClone(msg);
        for (const other of peers) {
          if (other === peer || other.closed) continue;
          for (const fn of other.listeners) fn({ data: copy });
        }
      },
      addEventListener(_type: "message", fn: (e: { data: unknown }) => void) {
        peer.listeners.add(fn);
      },
      removeEventListener(_type: "message", fn: (e: { data: unknown }) => void) {
        peer.listeners.delete(fn);
      },
      close() {
        peer.closed = true;
        peers.delete(peer);
      },
    };
  };
}

function sharedStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function makeTab(storage: ReturnType<typeof sharedStorage>, createChannel: ReturnType<typeof channelHub>, clock: () => number) {
  const { document, window: win } = page();
  Object.defineProperty(win, "localStorage", { configurable: true, value: storage });
  const tabs = new TabCoordinator({ win, doc: document, now: clock, createChannel, heartbeatMs: 0 });
  return { tabs, win, document };
}

function sampleList(ids: number[]): InboxList {
  const items: InboxItem[] = ids.map((id) => ({
    id,
    key: `Ticket:${id}`,
    event: "commented",
    channel: "direct",
    detail: null,
    is_read: false,
    actor: 2,
    date: "2026-01-01 10:00:00",
    ts: 1767261600 + id,
    queue: "mine",
  }));
  const objects: InboxList["objects"] = {};
  for (const id of ids) {
    objects[`Ticket:${id}`] = { type: "Ticket", id, title: `T${id}`, url: `/front/ticket.form.php?id=${id}`, status: 2 };
  }
  return {
    enabled: true,
    items,
    objects,
    users: { "2": "Alice" },
    counts: { all: ids.length, mine: ids.length },
    preferences: { sound_enabled: true, update_message_style: "priority", resolved_closed_style: "separate" },
    can_see_others: false,
  };
}

test("latest opened tab claims leadership; focus transfers it; closing promotes survivor", () => {
  let now = 1_000;
  const storage = sharedStorage();
  const hub = channelHub();

  const t1 = makeTab(storage, hub, () => now);
  const t1States: boolean[] = [];
  t1.tabs.onLeaderChange((l) => t1States.push(l));
  assert.equal(t1.tabs.isLeader(), true);

  now += 500;
  const t2 = makeTab(storage, hub, () => now);
  const t2States: boolean[] = [];
  t2.tabs.onLeaderChange((l) => t2States.push(l));
  assert.equal(t2.tabs.isLeader(), true, "newest opened tab is leader");
  assert.equal(t1.tabs.isLeader(), false, "previous tab stepped down");
  assert.deepEqual(t1States, [false]);

  // Focusing tab 1 makes it leader again
  now += 500;
  t1.win.dispatchEvent(event("focus"));
  assert.equal(t1.tabs.isLeader(), true);
  assert.equal(t2.tabs.isLeader(), false);
  assert.deepEqual(t2States, [false]);

  // Closing leader (tab 1) promotes surviving tab 2 immediately
  now += 500;
  t1.tabs.destroy();
  assert.equal(t2.tabs.isLeader(), true, "surviving tab takes over on leader close");
  assert.deepEqual(t2States, [false, true]);
  t2.tabs.destroy();
});

test("leader fetches ajax/inbox.php once and broadcasts to followers (zero follower HTTP call)", async () => {
  let now = 10_000;
  const storage = sharedStorage();
  const hub = channelHub();

  const t1 = makeTab(storage, hub, () => now);
  now += 100;
  const t2 = makeTab(storage, hub, () => now);
  assert.equal(t2.tabs.isLeader(), true);
  assert.equal(t1.tabs.isLeader(), false);

  let fetches = 0;
  let current = sampleList([1]);
  const api = {
    list: async () => {
      fetches++;
      return current;
    },
    act: async () => current,
    savePreferences: async () => null,
    assign: async () => null,
  } as unknown as InboxApi;

  const scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const fakeTimers = {
    setTimeout: (fn: () => void, ms: number) => {
      const entry = { fn, ms, cancelled: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeout: (h: unknown) => {
      (h as { cancelled: boolean }).cancelled = true;
    },
  };

  const c1 = new InboxController(api, false, { tabs: t1.tabs, ...fakeTimers });
  const c2 = new InboxController(api, false, { tabs: t2.tabs, ...fakeTimers });
  c1.seed(current);
  c2.seed(current);

  // Both tabs receive a WS notification push at the same time
  current = sampleList([1, 2]);
  c1.refresh(true);
  c2.refresh(true);

  assert.equal(scheduled.length, 2);
  // Follower scheduled with fallback delay (1500 ms), leader with debounce (250 ms)
  assert.ok(scheduled[0]!.ms > scheduled[1]!.ms, "follower waits longer than leader");

  // Leader's timer fires first -> fetches once and broadcasts to follower
  scheduled[1]!.fn();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(fetches, 1, "only leader called ajax/inbox.php");
  assert.equal(scheduled[0]!.cancelled, true, "follower fallback timer was cancelled by broadcast");
  assert.equal(c1.list?.counts.all, 2, "follower received updated list via BroadcastChannel");
  assert.equal(c2.list?.counts.all, 2);

  t1.tabs.destroy();
  t2.tabs.destroy();
});

test("cross-tab chime cooldown allows only one tab to chime per burst, and ring request falls back to sibling", () => {
  let now = 50_000;
  const storage = sharedStorage();
  const hub = channelHub();

  const t1 = makeTab(storage, hub, () => now);
  now += 100;
  const t2 = makeTab(storage, hub, () => now);

  assert.equal(t2.tabs.claimChime(), true, "first claim succeeds");
  assert.equal(t1.tabs.claimChime(), false, "second tab within cooldown is suppressed");

  now += CHIME_COOLDOWN_MS;
  assert.equal(t1.tabs.claimChime(), true, "claim succeeds after cooldown elapses");

  // Leader requests a ring from a sibling (e.g. leader audio is locked)
  const received: string[] = [];
  t1.tabs.onRingRequest((k) => received.push(k));
  t2.tabs.requestRing("mention");
  assert.deepEqual(received, ["mention"]);

  t1.tabs.destroy();
  t2.tabs.destroy();
});

test("timeline BroadcastChannel shares fetched HTML with sibling tabs on the same room", () => {
  let now = 80_000;
  const storage = sharedStorage();
  const hub = channelHub();

  const t1 = makeTab(storage, hub, () => now);
  now += 100;
  const t2 = makeTab(storage, hub, () => now);

  const got1: Array<{ room: string; url: string; html: string }> = [];
  const got2: Array<{ room: string; url: string; html: string }> = [];
  t1.tabs.onTimeline((m) => got1.push(m));
  t2.tabs.onTimeline((m) => got2.push(m));

  t2.tabs.broadcastTimeline("Ticket:42", "/ajax/common.tabs.php?id=42", "<div class='itil-timeline'></div>");
  assert.equal(got2.length, 0, "sender does not receive its own broadcast");
  assert.deepEqual(got1, [{ room: "Ticket:42", url: "/ajax/common.tabs.php?id=42", html: "<div class='itil-timeline'></div>" }]);

  t1.tabs.destroy();
  t2.tabs.destroy();
});
