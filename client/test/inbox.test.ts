import assert from "node:assert/strict";
import { test } from "node:test";

import { InboxController } from "../src/bell.ts";
import {
  arrivals,
  authors,
  eventText,
  groups,
  groupText,
  type InboxApi,
  type InboxItem,
  type InboxList,
  inTab,
  LABELS,
  matchesQuery,
  type Preferences,
  shouldRing,
  soundKind,
  tabs,
  timeAgo,
} from "../src/inbox.ts";
import { inPeriod } from "../src/page.ts";

const en = LABELS.en;
const prefs: Preferences = {
  update_message_style: "priority",
  resolved_closed_style: "separate",
  show_resolved: true,
  show_closed: true,
  sound_enabled: true,
  sound_new: true,
  sound_mine: true,
  sound_team: true,
  sound_observed: true,
  sound_requested: true,
  sound_other: true,
  sound_ended: false,
};

function item(p: Partial<InboxItem>): InboxItem {
  return { id: 1, key: "Ticket:1", event: "commented", channel: "direct", detail: null, is_read: false, actor: 7, date: "2026-11-24 10:00:00", ts: Date.UTC(2026, 10, 24, 10) / 1000, queue: "mine", ...p };
}

function list(items: InboxItem[], p: Partial<Preferences> = {}): InboxList {
  const objects: InboxList["objects"] = {};
  for (const i of items) objects[i.key] = { type: "Ticket", id: Number(i.key.split(":")[1]), title: `T${i.key}`, url: "/front/ticket.form.php?id=1", status: 2 };
  return { enabled: true, items, objects, users: { "7": "Alice" }, counts: { all: 0 } as InboxList["counts"], preferences: { ...prefs, ...p } as Preferences, can_see_others: false };
}

test("tabs follow rights and preferences", () => {
  assert.deepEqual(tabs(prefs, false), ["all", "new", "mine", "team", "observed", "requested", "resolved", "closed"]);
  assert.deepEqual(tabs(prefs, true), ["all", "new", "mine", "team", "observed", "requested", "other", "resolved", "closed"]);
  assert.deepEqual(tabs({ ...prefs, resolved_closed_style: "ended" }, false).slice(-1), ["ended"]);
  assert.deepEqual(tabs({ ...prefs, show_resolved: false, show_closed: false }, false), ["all", "new", "mine", "team", "observed", "requested"]);
  assert.deepEqual(tabs(prefs, true, "helpdesk"), ["all"]);
});

test("observed and requested filters match primary queues and overlapping roles, excluding resolved/closed", () => {
  assert.equal(inTab("observed", "observed"), true);
  assert.equal(inTab("requested", "requested"), true);
  assert.equal(inTab("team", "observed", ["observer"]), true);
  assert.equal(inTab("new", "requested", ["requester"]), true);
  assert.equal(inTab("observed", "requested", ["observer", "requester"]), true);
  assert.equal(inTab("resolved", "observed", ["observer"]), false);
  assert.equal(inTab("closed", "requested", ["requester"]), false);

  const l = list([
    item({ id: 1, key: "Ticket:1", queue: "observed", roles: ["observer"], ts: 100 }),
    item({ id: 2, key: "Ticket:2", queue: "team", roles: ["observer"], ts: 200 }),
    item({ id: 3, key: "Ticket:3", queue: "requested", roles: ["requester"], ts: 300 }),
    item({ id: 4, key: "Ticket:4", queue: "new", roles: ["requester"], ts: 400 }),
    item({ id: 5, key: "Ticket:5", queue: "resolved", roles: ["observer", "requester"], ts: 500 }),
  ]);
  assert.deepEqual(groups(l, "observed").map((g) => g.key), ["Ticket:2", "Ticket:1"]);
  assert.deepEqual(groups(l, "requested").map((g) => g.key), ["Ticket:4", "Ticket:3"]);
  assert.deepEqual(groups(l, "resolved").map((g) => g.key), ["Ticket:5"]);
  assert.equal(shouldRing([item({ queue: "observed" })], prefs), true);
  assert.equal(shouldRing([item({ queue: "observed" })], { ...prefs, sound_observed: false }), false);
  assert.equal(shouldRing([item({ queue: "requested" })], { ...prefs, sound_requested: false }), false);
});

test("update messages: priority, combined, multiple", () => {
  const up = item({ event: "updated", detail: { fields: ["content", "priority", "urgency"] } });
  assert.equal(eventText(up, "priority", en), "Priority changed");
  assert.equal(eventText(up, "combined", en), "Priority changed + Description updated");
  assert.equal(eventText(up, "multiple", en), "Multiple changes");
  assert.equal(eventText(item({ event: "updated", detail: { fields: ["name"] } }), "multiple", en), "Title changed");
});

test("event texts depend on channel and status", () => {
  assert.equal(eventText(item({ event: "assigned", channel: "group" }), "priority", en), "Your group has been assigned");
  assert.equal(eventText(item({ event: "created", channel: "broadcast" }), "priority", en), "New unassigned ticket");
  assert.equal(eventText(item({ event: "validation_done", detail: { status: 4 } }), "priority", en), "Approval refused");
  assert.equal(eventText(item({ event: "validation_done", detail: { status: 3 } }), "priority", LABELS.fr), "Validation acceptée");
});

test("new events: role, group, pending reason; a known text for each", () => {
  const fr = LABELS.fr;
  assert.equal(eventText(item({ event: "actor_added", detail: { role: "observer" } }), "priority", en), "You were added as an observer");
  assert.equal(eventText(item({ event: "actor_added", channel: "group", detail: { role: "requester" } }), "priority", en), "Your group was added as a requester");
  assert.equal(eventText(item({ event: "actor_added", detail: { role: "requester" } }), "priority", fr), "Vous avez été ajouté comme demandeur");
  assert.equal(eventText(item({ event: "pending_added", detail: { reason: "Supplier" } }), "priority", en), "Put on hold: Supplier");
  assert.equal(eventText(item({ event: "pending_added", detail: { reason: "Fournisseur" } }), "priority", fr), "Mis en attente : Fournisseur");
  assert.equal(eventText(item({ event: "pending_added" }), "priority", en), "Put on hold");
  for (const event of ["document_added", "pending_removed", "followup_updated", "followup_deleted", "task_updated", "task_deleted", "planning_recall", "validation_reminder"]) {
    for (const t of [en, fr]) {
      const text = eventText(item({ event }), "priority", t);
      assert.ok(text && text !== t.events.updated, `${event}: its own text`);
    }
  }
  // An approval reminder outranks a followup on the same item.
  const g = groups(list([item({ id: 1, event: "commented" }), item({ id: 2, event: "validation_reminder" })]), "all")[0];
  assert.equal(groupText(g, "priority", en), "Approval still waiting");
});

test("folded notifications: counted, every author named", () => {
  const fr = LABELS.fr;
  assert.equal(eventText(item({ event: "commented", detail: { count: 2 } }), "priority", fr), "2 nouveaux suivis");
  assert.equal(eventText(item({ event: "task_added", detail: { count: 3 } }), "priority", en), "3 new tasks");
  assert.equal(eventText(item({ event: "document_added", detail: { count: 2 } }), "priority", en), "2 new documents");
  assert.equal(eventText(item({ event: "commented", detail: { count: 1 } }), "priority", en), "New followup");
  assert.equal(eventText(item({ event: "updated", detail: { fields: ["name"], count: 2 } }), "priority", en), "Title changed", "fields say it, not a count");
  const l = { ...list([]), users: { "7": "Alice", "8": "Bob" } };
  assert.equal(authors(l, item({ actor: 8, detail: { actors: [7, 8] } }), en), "Alice, Bob");
  assert.equal(authors(l, item({ actor: 8 }), en), "Bob");
});

test("grouped per item, most important event first", () => {
  const l = list([
    item({ id: 1, event: "commented", date: "2026-11-24 10:00:00", ts: 1_000 }),
    item({ id: 2, event: "solution_refused", date: "2026-11-24 09:00:00", ts: 900 }),
    // Ordered by the instant, not the text (a DST change makes wall-clock text go back).
    item({ id: 3, key: "Ticket:2", event: "task_added", date: "2026-11-24 08:00:00", ts: 1_100, queue: "team" }),
    item({ id: 4, key: "Ticket:3", event: "assigned", is_read: true }),
  ]);
  const gs = groups(l, "all");
  assert.deepEqual(gs.map((g) => g.key), ["Ticket:2", "Ticket:1"], "newest first, read hidden");
  assert.deepEqual([gs[1].date, gs[1].ts], ["2026-11-24 10:00:00", 1_000], "a group shows its newest event's date");
  assert.equal(groupText(gs[1], "priority", en), "Solution refused");
  assert.equal(groupText(gs[1], "combined", en), "Solution refused + New followup");
  assert.equal(groupText(gs[1], "multiple", en), "2 updates");
  assert.deepEqual(groups(l, "team").map((g) => g.key), ["Ticket:2"]);
  assert.equal(groups(l, "all", true).length, 3, "with read ones");
});

test("only new unread arrivals ring, per queue sound preference", () => {
  const before = list([item({ id: 1 })]);
  const after = list([item({ id: 1 }), item({ id: 2, key: "Ticket:2", queue: "closed" })]);
  const fresh = arrivals(before, after);
  assert.deepEqual(fresh.map((i) => i.id), [2]);
  assert.equal(shouldRing(fresh, prefs), false, "closed: sound_ended is off by default");
  assert.equal(shouldRing(fresh, { ...prefs, sound_ended: true }), true);
  assert.equal(shouldRing([item({ queue: "mine" })], { ...prefs, sound_enabled: false }), false);
  assert.deepEqual(arrivals(null, after), [], "first load never rings");
});

test("time ago and periods", () => {
  const now = new Date("2026-11-24T12:00:00Z");
  const at = (iso: string) => Date.parse(iso) / 1000;
  assert.equal(timeAgo(at("2026-11-24T11:59:30Z"), now, en), "just now");
  assert.equal(timeAgo(at("2026-11-24T11:15:00Z"), now, en), "45 min ago");
  assert.equal(timeAgo(at("2026-11-22T12:00:00Z"), now, LABELS.fr), "il y a 2 j");
  // A GLPI in UTC+14 (its `date` "2026-11-25 01:59:30") and a browser elsewhere: the
  // instant decides, not the wall-clock text (issue #6: it said "1 h ago" off by an hour).
  assert.equal(timeAgo(at("2026-11-25T01:59:30+14:00"), now, en), "just now");
  assert.equal(timeAgo(at("2026-11-24T12:00:05Z"), now, en), "just now", "a server clock slightly ahead");
  assert.ok(inPeriod(now.getTime() / 1000 - 60, "today", now));
  assert.ok(!inPeriod(at("2026-11-10T01:00:00Z"), "week", now));
  assert.ok(inPeriod(at("2026-11-10T01:00:00Z"), "month", now));
  assert.ok(inPeriod(0, "", now));
});

test("a notification folded into an unread one (same row, later date) is an arrival: it rings", () => {
  const first = item({ id: 9, event: "commented", date: "2026-11-24 10:00:00", ts: 1_000 });
  const folded = item({ id: 9, event: "commented", detail: { count: 2 }, date: "2026-11-24 11:00:00", ts: 4_600 });
  assert.equal(arrivals(list([first]), list([folded])).length, 1, "the second followup rings");
  assert.equal(arrivals(list([folded]), list([folded])).length, 0, "the same state again: nothing new");
});

test("controller: one request per burst, rings only on alert with arrivals", async () => {
  let calls = 0;
  let items = [item({ id: 1 })];
  const api = { list: async () => (calls++, list(items)), act: async () => list(items) } as unknown as InboxApi;
  const ctl = new InboxController(api);
  const rings: boolean[] = [];
  ctl.onChange((_l, ring) => rings.push(ring));
  await ctl.load();
  items = [item({ id: 1 }), item({ id: 2, key: "Ticket:2" })];
  ctl.refresh(true);
  ctl.refresh(false);
  ctl.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await ctl.load(); // waits for the debounced one
  assert.equal(calls, 3, "initial + one debounced + explicit");
  assert.deepEqual(rings, [false, true, false]);
});

test("mentions say where, and come before most other events", () => {
  assert.equal(eventText(item({ event: "mentioned", detail: { in: "followup" } }), "priority", en), "You were mentioned in a followup");
  assert.equal(eventText(item({ event: "mentioned", detail: { in: "solution" } }), "priority", LABELS.fr), "Vous avez été mentionné dans une solution");
  assert.equal(eventText(item({ event: "mentioned", detail: null }), "priority", en), "You were mentioned");
});

test("SLA Tribunal: its own text in both languages", () => {
  assert.equal(eventText(item({ event: "sla_tribunal", channel: "group", detail: { loser: 7 } }), "priority", en), "Sentenced by the SLA Tribunal");
  assert.equal(eventText(item({ event: "sla_tribunal", channel: "group", detail: { loser: 7 } }), "priority", LABELS.fr), "Désigné(e) par le Tribunal du SLA");
});

test("time-to-resolve alerts: their texts, and they outrank most events", () => {
  assert.equal(eventText(item({ event: "ttr_soon", detail: null }), "priority", en), "Time to resolve soon");
  assert.equal(eventText(item({ event: "ttr_late", detail: null }), "priority", LABELS.fr), "Échéance de résolution dépassée");
  const l = list([
    item({ id: 1, event: "commented", ts: 3 }),
    item({ id: 2, event: "ttr_late", ts: 1 }),
    item({ id: 3, event: "assigned", ts: 2 }),
  ]);
  assert.equal(groupText(groups(l, "all")[0], "priority", en), "Time to resolve passed", "the most important of the item's events");
});

test("InboxApi: the plugin's endpoints, GET to read and POST to act, failures as null", async () => {
  const { InboxApi, labelsFor } = await import("../src/inbox.ts");
  assert.equal(labelsFor("fr-FR"), LABELS.fr);
  assert.equal(labelsFor("de"), LABELS.en);
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const empty = list([]);
  let reply: { ok: boolean; status: number; json: () => Promise<unknown> } = { ok: true, status: 200, json: async () => empty };
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    return reply;
  }) as unknown as typeof fetch;
  (globalThis as any).document = { querySelector: () => null };
  const api = new InboxApi("/glpi", fetchFn);
  assert.deepEqual(await api.list({ read: true, full: true }), empty);
  await api.act({ action: "read_item", item: "Ticket:1" });
  await api.savePreferences({ sound_enabled: false });
  await api.assign("Ticket:2");
  assert.deepEqual(calls, [
    { url: "/glpi/plugins/realtime/ajax/inbox.php?read=1&full=1", method: "GET", body: undefined },
    { url: "/glpi/plugins/realtime/ajax/inbox.php?read=0&full=0", method: "POST", body: { action: "read_item", item: "Ticket:1" } },
    { url: "/glpi/plugins/realtime/ajax/preferences.php", method: "POST", body: { sound_enabled: false } },
    { url: "/glpi/plugins/realtime/ajax/assign.php", method: "POST", body: { item: "Ticket:2" } },
  ]);
  reply = { ok: true, status: 200, json: async () => ({ enabled: false }) };
  assert.equal(await api.list(), null, "the bell disabled: nothing");
  assert.equal(await api.act({}), null);
  reply = { ok: false, status: 500, json: async () => ({}) };
  assert.equal(await api.list(), null, "server error");
  reply = { ok: false, status: 403, json: async () => ({ ok: false, message: "No right" }) };
  assert.deepEqual(await api.assign("Ticket:3"), { ok: false, message: "No right" }, "a 403 says why");
  reply = { ok: true, status: 200, json: async () => { throw new Error("not JSON"); } };
  assert.equal(await api.list(), null, "a login page instead of JSON");
  delete (globalThis as any).document;
});

test("parseList: what ajax/inbox.php answers, checked before the bell draws it", async () => {
  const { parseList } = await import("../src/inbox.ts");
  const ok = list([item({})]);
  assert.deepEqual(parseList(JSON.parse(JSON.stringify(ok))), ok);
  // PHP encodes an empty associative array as [].
  assert.deepEqual(parseList({ ...ok, items: [], objects: [], users: [], counts: [] }), { ...ok, items: [], objects: {}, users: {}, counts: {} });
  // ... and one keyed 0, 1...: the users of a list whose only author is GLPI (uid 0, the
  // unassigned tickets a technician sees) come as [""].
  assert.deepEqual(parseList({ ...ok, users: [""] })?.users, { "0": "" });
  assert.deepEqual(parseList({ ...ok, users: ["", "Alice"] })?.users, { "0": "", "1": "Alice" });
  assert.equal(parseList({ enabled: false }), null, "the bell disabled");
  assert.equal(parseList({ ...ok, preferences: undefined }), null);
  assert.equal(parseList({ ...ok, preferences: { ...prefs, update_message_style: "loud" } }), null);
  assert.equal(parseList({ ...ok, items: {} }), null);
  assert.equal(parseList("<html>"), null);
  // Rows that are not what the bell draws are left out; their detail is narrowed.
  const parsed = parseList({
    ...ok,
    items: [
      item({ id: 2 }),
      { ...item({}), queue: "elsewhere" },
      { ...item({}), ts: "yesterday" },
      null,
      { ...item({ id: 3, queue: "observed" }), roles: ["observer", "invalid", 42], detail: { fields: { 0: "name" }, actors: [7, "8"], status: "4", count: 2 } },
      { ...item({ id: 4, queue: "requested" }), roles: [] },
    ],
    objects: { ...ok.objects, "Ticket:9": { type: "Ticket", id: "9" } },
    users: { "7": "Alice", "8": 8 },
    interface: "kiosk",
  });
  assert.deepEqual(parsed?.items.map((i) => i.id), [2, 3, 4]);
  assert.deepEqual(parsed?.items[1]?.detail, { actors: [7], count: 2 });
  assert.deepEqual(parsed?.items[1]?.roles, ["observer"]);
  assert.equal(parsed?.items[2]?.roles, undefined);
  assert.deepEqual(Object.keys(parsed?.objects ?? {}), ["Ticket:1"]);
  assert.deepEqual(parsed?.users, { "7": "Alice" });
  assert.equal(parsed && "interface" in parsed, false);
  // Rendering the narrowed list works ("fields" was not a list: generic text).
  assert.equal(eventText({ ...item({ event: "updated" }), detail: { fields: [] } }, "priority", en), "Item updated");
});

test("tab hints and UX clarity labels cover every tab in FR and EN", () => {
  const allTabs = ["all", "new", "mine", "team", "observed", "requested", "other", "resolved", "closed", "ended"] as const;
  for (const t of [LABELS.en, LABELS.fr]) {
    for (const tab of allTabs) {
      assert.ok(t.tabHints[tab].length > 0, `tabHints.${tab} non-empty`);
    }
    assert.ok(t.markTabHint(t.tabs.team).includes(t.tabs.team));
    assert.ok(t.showEvents(2).includes("2"));
    assert.ok(t.hideEvents(2).includes("2"));
    for (const key of ["assumeFailed", "muteSound", "unmuteSound", "searchToggle", "searchPlaceholder", "clearSearch", "noMatches"] as const) {
      assert.ok(t[key].length > 0, `${key} non-empty`);
    }
  }
});

test("matchesQuery filters by id, title, entity, requesters, event summary, or any event author", () => {
  const l = list([
    item({ id: 1, key: "Ticket:42", event: "commented", actor: 7, ts: 200 }),
    item({ id: 2, key: "Ticket:42", event: "assigned", actor: 8, ts: 100 }),
    item({ id: 3, key: "Ticket:99", event: "solution", actor: 7, ts: 150 }),
  ]);
  l.users = { "7": "Alice", "8": "Bob" };
  l.objects["Ticket:42"] = { ...l.objects["Ticket:42"], title: "VPN broken", entity: "Root > Paris", requesters: ["Carol"] };
  l.objects["Ticket:99"] = { ...l.objects["Ticket:99"], title: "Printer jam", entity: "Root > Lyon", requesters: ["Dave"] };
  const gs = groups(l, "all");
  const t42 = gs.find((g) => g.key === "Ticket:42")!;
  const t99 = gs.find((g) => g.key === "Ticket:99")!;

  assert.equal(matchesQuery(l, t42, "", en), true);
  assert.equal(matchesQuery(l, t42, "   ", en), true);
  assert.equal(matchesQuery(l, t42, "#42", en), true);
  assert.equal(matchesQuery(l, t42, "42", en), true);
  assert.equal(matchesQuery(l, t99, "#42", en), false);
  assert.equal(matchesQuery(l, t42, "vpn", en), true);
  assert.equal(matchesQuery(l, t42, "PARIS", en), true);
  assert.equal(matchesQuery(l, t42, "carol", en), true);
  assert.equal(matchesQuery(l, t42, "bob", en), true, "matches non-latest folded event author");
  assert.equal(matchesQuery(l, t99, "solution proposed", en), true, "matches event summary");
  assert.equal(matchesQuery(l, t42, "nonexistent", en), false);
});

test("soundKind distinguishes urgent (SLA / priority >= 5), mention, and default", () => {
  const objs: InboxList["objects"] = {
    "Ticket:1": { type: "Ticket", id: 1, title: "Normal", url: "/t/1", status: 2, priority: 3 },
    "Ticket:2": { type: "Ticket", id: 2, title: "High", url: "/t/2", status: 2, priority: 4 },
    "Ticket:3": { type: "Ticket", id: 3, title: "Very high", url: "/t/3", status: 2, priority: 5 },
    "Ticket:4": { type: "Ticket", id: 4, title: "Major", url: "/t/4", status: 2, priority: 6 },
  };
  assert.equal(soundKind([item({ key: "Ticket:1", event: "commented" })], objs), "default");
  assert.equal(soundKind([item({ key: "Ticket:2", event: "commented" })], objs), "default");
  assert.equal(soundKind([item({ key: "Ticket:1", event: "mentioned" })], objs), "mention");
  assert.equal(soundKind([item({ key: "Ticket:1", event: "ttr_soon" })], objs), "urgent");
  assert.equal(soundKind([item({ key: "Ticket:1", event: "ttr_late" })], objs), "urgent");
  assert.equal(soundKind([item({ key: "Ticket:3", event: "commented" })], objs), "urgent");
  assert.equal(soundKind([item({ key: "Ticket:4", event: "commented" })], objs), "urgent");
  assert.equal(
    soundKind([item({ key: "Ticket:1", event: "mentioned" }), item({ key: "Ticket:3", event: "commented" })], objs),
    "urgent",
    "urgent outranks mention",
  );
});

test("filterByAlertLevel separates bell reception from sound/desktop alert thresholds", async () => {
  const { filterByAlertLevel } = await import("../src/inbox.ts");
  const objs: InboxList["objects"] = {
    "Ticket:1": { type: "Ticket", id: 1, title: "Normal team", url: "/t/1", status: 2, priority: 3 },
    "Ticket:2": { type: "Ticket", id: 2, title: "High team", url: "/t/2", status: 2, priority: 4 },
    "Ticket:3": { type: "Ticket", id: 3, title: "Very high", url: "/t/3", status: 2, priority: 5 },
    "Ticket:4": { type: "Ticket", id: 4, title: "Mine normal", url: "/t/4", status: 2, priority: 3 },
  };
  const items = [
    item({ id: 1, key: "Ticket:1", queue: "team", event: "commented" }),
    item({ id: 2, key: "Ticket:2", queue: "team", event: "commented" }),
    item({ id: 3, key: "Ticket:3", queue: "team", event: "commented" }),
    item({ id: 4, key: "Ticket:4", queue: "mine", event: "commented" }),
    item({ id: 5, key: "Ticket:1", queue: "team", event: "mentioned" }),
    item({ id: 6, key: "Ticket:1", queue: "team", event: "validation_asked" }),
    item({ id: 7, key: "Ticket:1", queue: "team", event: "ttr_soon" }),
  ];

  assert.equal(filterByAlertLevel(items, objs, { ...prefs, alert_level: "all" }).length, 7);
  assert.deepEqual(
    filterByAlertLevel(items, objs, { ...prefs, alert_level: "important" }).map((i) => i.id),
    [2, 3, 4, 5, 6, 7],
    "important keeps priority >= 4, mine, mentions, approvals, SLA; drops normal team followup",
  );
  assert.deepEqual(
    filterByAlertLevel(items, objs, { ...prefs, alert_level: "urgent" }).map((i) => i.id),
    [3, 5, 7],
    "urgent keeps only priority >= 5, mentions, and SLA",
  );
});

test("custom plugin event preserves detail.message through parseList and renders it in eventText", async () => {
  const { parseList } = await import("../src/inbox.ts");
  const raw = list([item({ id: 9, event: "sensitive_document", detail: { message: "Sensitive data detected" } })]);
  const parsed = parseList(raw);
  assert.equal(parsed?.items[0]?.detail?.message, "Sensitive data detected");
  assert.equal(eventText(parsed!.items[0]!, "priority", en), "Sensitive data detected");
  assert.equal(eventText(item({ event: "unknown_custom", detail: null }), "priority", en), en.events.updated);
});

test("InboxApi.list/act/assign catch network errors cleanly instead of throwing unhandled rejections", async () => {
  const { InboxApi } = await import("../src/inbox.ts");
  const api = new InboxApi("/glpi", async () => {
    throw new TypeError("Failed to fetch");
  });
  assert.equal(await api.list(), null, "network error resolves to null instead of rejecting");
  assert.equal(await api.assign("Ticket:1"), null);
});
