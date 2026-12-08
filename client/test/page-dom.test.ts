import assert from "node:assert/strict";
import { test } from "node:test";

import { InboxController } from "../src/bell.ts";
import { type InboxApi, type InboxItem, type InboxList, LABELS, type Preferences } from "../src/inbox.ts";
import { InboxPage } from "../src/page.ts";
import { event, page, tick } from "./dom.ts";

// The full notifications page (front/notifications.php) in a DOM without a browser.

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
  sound_other: true,
  sound_ended: false,
};
const now = Date.now() / 1000;

function item(p: Partial<InboxItem>): InboxItem {
  return { id: 1, key: "Ticket:1", event: "commented", channel: "direct", detail: null, is_read: false, actor: 7, date: "2026-11-24 10:00:00", ts: now - 60, queue: "mine", ...p };
}

function list(items: InboxItem[], statuses: Record<string, [number, string]> = {}): InboxList {
  const objects: InboxList["objects"] = {};
  for (const i of items) {
    const id = Number(i.key.split(":")[1]);
    const [status, label] = statuses[i.key] ?? [2, "Processing"];
    objects[i.key] = { type: "Ticket", id, title: `Ticket ${id}`, url: `/front/ticket.form.php?id=${id}`, status, status_label: label, can_assign: true } as InboxList["objects"][string];
  }
  const unread = new Set(items.filter((i) => !i.is_read).map((i) => i.key)).size;
  return { enabled: true, items, objects, users: { "7": "Alice" }, counts: { all: unread } as InboxList["counts"], preferences: { ...prefs }, can_see_others: false };
}

function setup(l: InboxList, ring?: () => void) {
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>`);
  const calls: { method: string; body?: unknown }[] = [];
  let current = l;
  let assignGate: Promise<void> | null = null;
  let assignResult: { ok: boolean; message: string } | null = { ok: true, message: "" };
  const api = {
    list: async () => (calls.push({ method: "list" }), current),
    act: async (body: Record<string, unknown>) => (calls.push({ method: "act", body }), current),
    savePreferences: async (p: unknown) => (calls.push({ method: "savePreferences", body: p }), { preferences: prefs }),
    assign: async (key: string) => {
      calls.push({ method: "assign", body: key });
      if (assignGate) await assignGate;
      return assignResult;
    },
  } as unknown as InboxApi;
  const ctl = new InboxController(api, true);
  new InboxPage(document.getElementById("root")!, ctl, api, en, ring);
  const rows = () => Array.from(document.querySelectorAll("tbody tr")).map((r) => r.getAttribute("data-key"));
  const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
  return {
    document,
    ctl,
    calls,
    rows,
    $,
    set: (n: InboxList) => (current = n),
    setAssignResult: (r: { ok: boolean; message: string } | null) => (assignResult = r),
    holdAssign: () => {
      let open!: () => void;
      assignGate = new Promise((r) => (open = r));
      return () => ((assignGate = null), open());
    },
  };
}

test("one row per item, newest first, unread marked; the read ones on demand", async () => {
  const { ctl, rows, $ } = setup(list([
    item({ id: 1, key: "Ticket:1", ts: now - 300 }),
    item({ id: 2, key: "Ticket:2", ts: now - 60 }),
    item({ id: 3, key: "Ticket:1", event: "assigned", ts: now - 600 }),
    item({ id: 4, key: "Ticket:3", is_read: true, ts: now - 30 }),
  ]));
  await ctl.load();
  assert.deepEqual(rows(), ["Ticket:2", "Ticket:1"], "per item, newest first, read hidden");
  assert.equal($("tr[data-key='Ticket:1']")?.classList.contains("is-unread"), true);
  assert.match($("tr[data-key='Ticket:1']")?.textContent ?? "", /Ticket 1.*Processing.*Alice/);
  assert.equal($(".badge.bg-danger")?.textContent, "2", "the unread count");

  const show = $<HTMLInputElement>("input[type=checkbox]")!;
  show.checked = true;
  show.dispatchEvent(event("change", {}, { bubbles: true }));
  await tick();
  await tick();
  assert.deepEqual(rows(), ["Ticket:3", "Ticket:2", "Ticket:1"], "with the read ones");
  assert.equal($("tr[data-key='Ticket:3']")?.classList.contains("is-unread"), false);
});

/** Chooses an option as a user would (linkedom has no select.value setter), then "change". */
function choose(select: HTMLSelectElement, value: string) {
  for (const o of Array.from(select.querySelectorAll("option"))) o.toggleAttribute("selected", o.getAttribute("value") === value);
  select.dispatchEvent(event("change", {}, { bubbles: true }));
}

test("tabs, status and period narrow the table; an empty view says so", async () => {
  const { ctl, rows, $, document } = setup(list(
    [item({ id: 1, key: "Ticket:1", queue: "mine" }), item({ id: 2, key: "Ticket:2", queue: "team", ts: now - 40 * 86400 })],
    { "Ticket:2": [4, "Pending"] },
  ));
  await ctl.load();
  [...document.querySelectorAll<HTMLElement>(".glpi-rt-tab")].find((b) => b.textContent?.startsWith(en.tabs.team))!.click();
  assert.deepEqual(rows(), ["Ticket:2"], "team tab");
  [...document.querySelectorAll<HTMLElement>(".glpi-rt-tab")].find((b) => b.textContent?.startsWith(en.tabs.all))!.click();

  const status = document.querySelectorAll<HTMLSelectElement>("select")[0];
  // Named for screen readers (no visible label): axe's select-name.
  assert.deepEqual(
    Array.from(document.querySelectorAll("select")).map((e) => e.getAttribute("aria-label")),
    [en.statusFilter, en.periodFilter, en.priorityFilter, en.entityFilter],
  );
  assert.deepEqual(Array.from(status.querySelectorAll("option")).map((o) => o.textContent), [en.allStatuses, "Processing", "Pending"]);
  choose(status, "4");
  assert.deepEqual(rows(), ["Ticket:2"], "status: pending");
  choose(document.querySelectorAll<HTMLSelectElement>("select")[1], "week"); // drawn again

  assert.deepEqual(rows(), [], "pending and within the week: none");
  assert.equal($(".glpi-rt-empty")?.textContent, en.empty);
});

test("actions: read, unread, mark the tab read, assume, open (read then go)", async () => {
  const l = list([item({ id: 5, key: "Ticket:1", queue: "new" }), item({ id: 6, key: "Ticket:2", is_read: true })]);
  const { ctl, calls, $ } = setup(l);
  ctl.withRead = true;
  await ctl.load();
  $<HTMLElement>(`tr[data-key='Ticket:1'] button[aria-label='${en.read}']`)!.click();
  await tick();
  assert.deepEqual(calls.at(-1), { method: "act", body: { action: "read_item", item: "Ticket:1" } });
  $<HTMLElement>(`tr[data-key='Ticket:2'] button[aria-label='${en.unread}']`)!.click();
  await tick();
  assert.deepEqual(calls.at(-1), { method: "act", body: { action: "unread", id: 6 } });
  [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes(en.markAll))!.click();
  await tick();
  assert.deepEqual(calls.at(-1), { method: "act", body: { action: "read_tab", tab: "all" } });
  assert.equal($(`tr[data-key='Ticket:2'] button[aria-label='${en.assume}']`) === null, true, "assume only on new items");
  $<HTMLElement>(`tr[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!.click();
  await tick();
  await tick();
  assert.deepEqual(calls.slice(-2).map((c) => c.method), ["assign", "list"]);

  const went: string[] = [];
  (globalThis as any).location = { set href(v: string) { went.push(v); } };
  $<HTMLElement>(`tr[data-key='Ticket:1'] a[aria-label='${en.open}']`)!.click();
  await tick();
  await tick();
  assert.deepEqual(calls.at(-1), { method: "act", body: { action: "read_item", item: "Ticket:1" } });
  assert.deepEqual(went, ["/front/ticket.form.php?id=1"]);
});

test("a link that is not GLPI's own is not made a link", async () => {
  const l = list([item({ key: "Ticket:1" })]);
  l.objects["Ticket:1"].url = "https://evil.example/x";
  const { ctl, $ } = setup(l);
  await ctl.load();
  assert.equal($("tr[data-key='Ticket:1'] a") === null, true);
  assert.match($("tr[data-key='Ticket:1']")?.textContent ?? "", /Ticket 1/);
});

test("the page's preferences: saved, then the list reloaded", async () => {
  let rings = 0;
  const { ctl, calls, $, document } = setup(list([item({})]), () => rings++);
  await ctl.load();
  $<HTMLElement>(`button[aria-label='${en.prefs}']`)!.click();
  const form = document.querySelector<HTMLFormElement>(".glpi-rt-prefs")!;
  assert.equal(form !== null, true, "the dialog opens");
  $<HTMLElement>(".glpi-rt-sound-test")!.click();
  assert.equal(rings, 1, "test sound works from the full page too");
  form.dispatchEvent(event("submit", {}, { cancelable: true }));
  await tick();
  await tick();
  const saved = calls.find((c) => c.method === "savePreferences")?.body as Record<string, unknown>;
  assert.equal(saved.update_message_style, "priority");
  assert.equal(calls.at(-1)?.method, "list", "reloaded after saving");
});

test("page tabs, contextual mark-all and assume buttons carry explanatory tooltips", async () => {
  const { ctl, $, document } = setup(list([item({ id: 1, key: "Ticket:1", queue: "new" })]));
  await ctl.load();

  const tabEls = [...document.querySelectorAll<HTMLElement>(".glpi-rt-tab")];
  assert.ok(tabEls.length > 0);
  for (const el of tabEls) {
    const tab = el.dataset.tab as keyof typeof en.tabHints;
    assert.equal(el.getAttribute("title"), en.tabHints[tab], `tab ${tab} has hint`);
  }

  const markAll = () => [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes(en.markAll))!;
  assert.equal(markAll().getAttribute("title"), en.markAllHint);
  $<HTMLElement>(".glpi-rt-tab[data-tab='team']")!.click();
  assert.equal(markAll().getAttribute("title"), en.markTabHint(en.tabs.team));

  $<HTMLElement>(".glpi-rt-tab[data-tab='all']")!.click();
  assert.equal($(`tr[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!.getAttribute("title"), en.assumeHint);
});

test("page links respect Ctrl/Cmd/Shift clicks and middle-click while marking read", async () => {
  const { ctl, calls, $ } = setup(list([item({ id: 1, key: "Ticket:1" })]));
  await ctl.load();
  const went: string[] = [];
  (globalThis as any).location = { set href(v: string) { went.push(v); } };

  for (const sel of ["tr[data-key='Ticket:1'] td:nth-child(2) a", `tr[data-key='Ticket:1'] a[aria-label='${en.open}']`]) {
    const before = calls.length;
    const ctrl = event("click", { button: 0, ctrlKey: true }, { bubbles: true, cancelable: true });
    $(sel)!.dispatchEvent(ctrl);
    await tick();
    assert.equal(ctrl.defaultPrevented, false, `${sel}: Ctrl+click not prevented`);
    assert.deepEqual(went, []);
    assert.deepEqual(calls.slice(before), [{ method: "act", body: { action: "read_item", item: "Ticket:1" } }]);

    const beforeMid = calls.length;
    $(sel)!.dispatchEvent(event("auxclick", { button: 1 }, { bubbles: true, cancelable: true }));
    await tick();
    assert.deepEqual(calls.slice(beforeMid), [{ method: "act", body: { action: "read_item", item: "Ticket:1" } }]);
  }

  // Plain click on title link marks read and navigates.
  $("tr[data-key='Ticket:1'] td:nth-child(2) a")!.click();
  await tick();
  await tick();
  assert.deepEqual(went, ["/front/ticket.form.php?id=1"]);
});

test("page assume feedback: disables button while pending and shows persistent status banner", async () => {
  const { ctl, holdAssign, setAssignResult, $ } = setup(list([item({ id: 1, key: "Ticket:1", queue: "new" })]));
  await ctl.load();
  const notice = $(".glpi-rt-page-notice")!;
  assert.equal(notice.hidden, true);
  assert.equal(notice.getAttribute("role"), "status");
  assert.equal(notice.getAttribute("aria-live"), "polite");

  const release = holdAssign();
  const btn = $<HTMLButtonElement>(`tr[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!;
  btn.click();
  assert.equal(btn.disabled, true, "disabled while request runs");
  release();
  await tick();
  await tick();
  assert.equal(notice.hidden, false, "persists across list reload");
  assert.equal(notice.classList.contains("is-error"), false);
  assert.equal(notice.textContent, en.assumed);

  setAssignResult({ ok: false, message: "Forbidden" });
  $<HTMLButtonElement>(`tr[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!.click();
  await tick();
  await tick();
  assert.equal(notice.classList.contains("is-error"), true);
  assert.equal(notice.textContent, "Forbidden");

  setAssignResult({ ok: false, message: "" });
  $<HTMLButtonElement>(`tr[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!.click();
  await tick();
  await tick();
  assert.equal(notice.classList.contains("is-error"), true);
  assert.equal(notice.textContent, en.assumeFailed);
});

test("page search filters live, preserves input element across reloads, and grouped events unfold", async () => {
  const l = list([
    item({ id: 1, key: "Ticket:10", event: "commented", actor: 7, ts: now - 30 }),
    item({ id: 2, key: "Ticket:10", event: "assigned", actor: 8, ts: now - 120 }),
    item({ id: 3, key: "Ticket:20", event: "solution", actor: 7, ts: now - 60 }),
  ]);
  l.users = { "7": "Alice", "8": "Bob" };
  l.objects["Ticket:10"] = { ...l.objects["Ticket:10"], title: "VPN outage", entity: "Paris" };
  l.objects["Ticket:20"] = { ...l.objects["Ticket:20"], title: "Printer ink", entity: "Lyon" };

  const { ctl, rows, $ } = setup(l);
  await ctl.load();

  // Grouped events unfold in the Detail cell for Ticket:10 (2 events), not Ticket:20 (1 event).
  const toggle = $<HTMLElement>("tr[data-key='Ticket:10'] .glpi-rt-sub-toggle")!;
  const sub = $<HTMLElement>("tr[data-key='Ticket:10'] .glpi-rt-n-sub")!;
  assert.ok(toggle !== null);
  assert.equal(toggle.textContent, "2");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("title"), en.showEvents(2));
  assert.equal(sub.hidden, true);
  assert.equal(sub.querySelectorAll("li").length, 2);
  assert.equal($("tr[data-key='Ticket:20'] .glpi-rt-sub-toggle") === null, true, "single-event row has no toggle");

  toggle.click();
  assert.equal(sub.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.getAttribute("title"), en.hideEvents(2));
  toggle.click();
  assert.equal(sub.hidden, true);

  // Search input filters rows and keeps the exact same DOM node across ctl.load() re-renders.
  const search = $<HTMLInputElement>(".glpi-rt-page-search")!;
  assert.equal(search.getAttribute("aria-label"), en.searchPlaceholder);
  search.value = "vpn";
  search.dispatchEvent(event("input", {}, { bubbles: true }));
  assert.deepEqual(rows(), ["Ticket:10"]);

  await ctl.load();
  assert.equal($(".glpi-rt-page-search") === search, true, "input node preserved across reloads");
  assert.equal(search.value, "vpn");
  assert.deepEqual(rows(), ["Ticket:10"]);

  search.value = "missing";
  search.dispatchEvent(event("input", {}, { bubbles: true }));
  assert.deepEqual(rows(), []);
  assert.equal($(".glpi-rt-empty")?.textContent, en.noMatches);

  search.dispatchEvent(event("keydown", { key: "Escape" }, { bubbles: true, cancelable: true }));
  assert.equal(search.value, "");
  assert.deepEqual(rows(), ["Ticket:10", "Ticket:20"]);
});

test("priority & entity filters narrow the table and sort options", async () => {
  const l = list([
    item({ id: 1, key: "Ticket:1", ts: now - 10 }),
    item({ id: 2, key: "Ticket:2", ts: now - 20 }),
    item({ id: 3, key: "Ticket:3", ts: now - 30 }),
  ]);
  l.objects["Ticket:1"] = { ...l.objects["Ticket:1"], priority: 5, priority_label: "Very high", entity: "Lyon" };
  l.objects["Ticket:2"] = { ...l.objects["Ticket:2"], priority: 3, priority_label: "Medium", entity: "Bordeaux" };
  l.objects["Ticket:3"] = { ...l.objects["Ticket:3"], priority: 4, priority_label: "High", entity: "Lyon" };

  const { ctl, rows, document } = setup(l);
  await ctl.load();

  const prioritySel = document.querySelector<HTMLSelectElement>(`select[aria-label='${en.priorityFilter}']`)!;
  const entitySel = document.querySelector<HTMLSelectElement>(`select[aria-label='${en.entityFilter}']`)!;
  assert.deepEqual(
    Array.from(prioritySel.querySelectorAll("option")).map((o) => [o.getAttribute("value"), o.textContent]),
    [["", en.allPriorities], ["3", "Medium"], ["4", "High"], ["5", "Very high"]],
    "priorities sorted numerically",
  );
  assert.deepEqual(
    Array.from(entitySel.querySelectorAll("option")).map((o) => [o.getAttribute("value"), o.textContent]),
    [["", en.allEntities], ["Bordeaux", "Bordeaux"], ["Lyon", "Lyon"]],
    "entities sorted alphabetically",
  );

  choose(prioritySel, "4");
  assert.deepEqual(rows(), ["Ticket:3"]);
  choose(prioritySel, "");
  assert.deepEqual(rows(), ["Ticket:1", "Ticket:2", "Ticket:3"]);

  choose(entitySel, "Lyon");
  assert.deepEqual(rows(), ["Ticket:1", "Ticket:3"]);
  choose(prioritySel, "5");
  assert.deepEqual(rows(), ["Ticket:1"]);
});

test("batch selection: select rows, select all, prune on filter, mark selected read", async () => {
  const l = list([
    item({ id: 1, key: "Ticket:1", queue: "mine", ts: now - 10 }),
    item({ id: 2, key: "Ticket:2", queue: "team", ts: now - 20 }),
    item({ id: 3, key: "Ticket:3", queue: "mine", ts: now - 30 }),
  ]);
  const { ctl, calls, $, document } = setup(l);
  await ctl.load();

  const batchBtn = $<HTMLButtonElement>(".glpi-rt-mark-selected")!;
  assert.equal(batchBtn.hidden, true, "hidden when nothing selected");

  // Select one row -> batch button appears with count (1) and master checkbox is indeterminate.
  const cb1 = $<HTMLInputElement>("input[data-select-key='Ticket:1']")!;
  cb1.checked = true;
  cb1.dispatchEvent(event("change", {}, { bubbles: true }));
  assert.equal(batchBtn.hidden, false);
  assert.ok(batchBtn.textContent?.includes(en.markSelected(1)));
  const master = $<HTMLInputElement>(`thead input[aria-label='${en.selectAll}']`)!;
  assert.equal(master.checked, false);
  assert.equal(master.indeterminate, true);

  // Select all via header checkbox -> all 3 selected.
  master.checked = true;
  master.dispatchEvent(event("change", {}, { bubbles: true }));
  assert.ok(batchBtn.textContent?.includes(en.markSelected(3)));
  assert.equal($<HTMLInputElement>("input[data-select-key='Ticket:2']")!.checked, true);

  // Switching tab prunes keys no longer visible (only Ticket:2 is in team).
  $<HTMLElement>(".glpi-rt-tab[data-tab='team']")!.click();
  assert.ok(batchBtn.textContent?.includes(en.markSelected(1)));

  // Back to all, select Ticket:1 and Ticket:3, click Mark selected read.
  $<HTMLElement>(".glpi-rt-tab[data-tab='all']")!.click();
  const c1 = $<HTMLInputElement>("input[data-select-key='Ticket:1']")!;
  const c2 = $<HTMLInputElement>("input[data-select-key='Ticket:2']")!;
  const c3 = $<HTMLInputElement>("input[data-select-key='Ticket:3']")!;
  c1.checked = true;
  c1.dispatchEvent(event("change", {}, { bubbles: true }));
  c2.checked = false;
  c2.dispatchEvent(event("change", {}, { bubbles: true }));
  c3.checked = true;
  c3.dispatchEvent(event("change", {}, { bubbles: true }));
  assert.ok(batchBtn.textContent?.includes(en.markSelected(2)));

  const before = calls.length;
  batchBtn.click();
  await tick();
  await tick();
  await tick();
  const afterCalls = calls.slice(before);
  assert.deepEqual(afterCalls, [
    { method: "act", body: { action: "read_item", item: "Ticket:1" } },
    { method: "act", body: { action: "read_item", item: "Ticket:3" } },
  ]);
  assert.equal(batchBtn.hidden, true, "selection cleared after batch read");
  void document;
});

test("Pass 3: InboxPage resets vanished status/priority/entity filters on live reload and keeps failed items selected in markSelected", async () => {
  const l1 = list(
    [item({ id: 1, key: "Ticket:1", ts: now - 10 }), item({ id: 2, key: "Ticket:2", ts: now - 20 })],
    { "Ticket:1": [2, "Processing"], "Ticket:2": [4, "Pending"] },
  );
  l1.objects["Ticket:1"] = { ...l1.objects["Ticket:1"], priority: 3, priority_label: "Medium", entity: "Paris" };
  l1.objects["Ticket:2"] = { ...l1.objects["Ticket:2"], priority: 5, priority_label: "Very high", entity: "Lyon" };

  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>`);
  let current = l1;
  const actOpts: Array<{ body: Record<string, unknown>; opts: unknown }> = [];
  let failItem: string | null = null;
  let listCalls = 0;
  const api = {
    list: async () => (listCalls++, current),
    act: async (body: Record<string, unknown>, opts?: unknown) => {
      actOpts.push({ body, opts });
      if (body.item === failItem) return null;
      return current;
    },
    savePreferences: async () => ({ preferences: prefs }),
    assign: async () => ({ ok: true, message: "" }),
  } as unknown as InboxApi;
  const ctl = new InboxController(api, true);
  new InboxPage(document.getElementById("root")!, ctl, api, en);
  const rows = () => Array.from(document.querySelectorAll("tbody tr")).map((r) => r.getAttribute("data-key"));

  await ctl.load();
  const statusSel = document.querySelector<HTMLSelectElement>(`select[aria-label='${en.statusFilter}']`)!;
  const prioritySel = document.querySelector<HTMLSelectElement>(`select[aria-label='${en.priorityFilter}']`)!;
  const entitySel = document.querySelector<HTMLSelectElement>(`select[aria-label='${en.entityFilter}']`)!;
  choose(statusSel, "4");
  choose(prioritySel, "5");
  choose(entitySel, "Lyon");
  assert.deepEqual(rows(), ["Ticket:2"]);

  // Ticket:2 disappears on live reload -> status "4", priority "5", entity "Lyon" vanish from <select>s
  // and MUST reset to "" so Ticket:1 is shown (not an empty table with dropdowns saying "All").
  const l2 = list([item({ id: 1, key: "Ticket:1", ts: now - 10 })], { "Ticket:1": [2, "Processing"] });
  l2.objects["Ticket:1"] = { ...l2.objects["Ticket:1"], priority: 3, priority_label: "Medium", entity: "Paris" };
  current = l2;
  await ctl.load();
  assert.deepEqual(rows(), ["Ticket:1"], "vanished filters reset to All instead of hiding remaining rows");

  // markSelected: if Ticket:2 fails (api.act returns null), Ticket:2 stays selected while Ticket:1 is unmarked.
  const l3 = list([item({ id: 1, key: "Ticket:1", ts: now - 10 }), item({ id: 2, key: "Ticket:2", ts: now - 20 })]);
  current = l3;
  await ctl.load();
  const cb1 = document.querySelector<HTMLInputElement>("input[data-select-key='Ticket:1']")!;
  const cb2 = document.querySelector<HTMLInputElement>("input[data-select-key='Ticket:2']")!;
  cb1.checked = true;
  cb1.dispatchEvent(event("change", {}, { bubbles: true }));
  cb2.checked = true;
  cb2.dispatchEvent(event("change", {}, { bubbles: true }));
  failItem = "Ticket:2";
  const batchBtn = document.querySelector<HTMLButtonElement>(".glpi-rt-mark-selected")!;
  batchBtn.click();
  await tick();
  await tick();
  await tick();
  assert.equal(batchBtn.hidden, false, "failed item stays selected");
  assert.ok(batchBtn.textContent?.includes(en.markSelected(1)), "only the 1 failed item remains selected");
  assert.equal(document.querySelector<HTMLInputElement>("input[data-select-key='Ticket:2']")?.checked, true);

  // When all succeed, last act() passes { read, full: true } and avoids an extra api.list() call.
  failItem = null;
  actOpts.length = 0;
  const listBefore = listCalls;
  batchBtn.click();
  await tick();
  await tick();
  await tick();
  assert.equal(listCalls, listBefore, "no extra api.list() round-trip when last act() returned full list");
  assert.deepEqual(actOpts.at(-1)?.opts, { read: ctl.withRead, full: true });
});

test("Pass 3 review: InboxPage.markSelected serializes behind in-flight ctl.act() so stale responses cannot overwrite batch commit", async () => {
  const initial = list([item({ id: 1, key: "Ticket:1", ts: now - 10 }), item({ id: 2, key: "Ticket:2", ts: now - 20 })]);
  const afterSingle = list([item({ id: 1, key: "Ticket:1", is_read: true, ts: now - 10 }), item({ id: 2, key: "Ticket:2", ts: now - 20 })]);
  const afterBatch = list([item({ id: 1, key: "Ticket:1", is_read: true, ts: now - 10 }), item({ id: 2, key: "Ticket:2", is_read: true, ts: now - 20 })]);
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>`);
  const order: string[] = [];
  let releaseSingle!: () => void;
  const api = {
    list: async () => initial,
    act: async (body: Record<string, unknown>) => {
      if (body.action === "read_tab") {
        order.push("single:start");
        await new Promise<void>((r) => { releaseSingle = r; });
        order.push("single:end");
        return afterSingle;
      }
      order.push(`batch:${String(body.item)}`);
      return afterBatch;
    },
    savePreferences: async () => ({ preferences: prefs }),
    assign: async () => ({ ok: true, message: "" }),
  } as unknown as InboxApi;
  const ctl = new InboxController(api, true);
  new InboxPage(document.getElementById("root")!, ctl, api, en);
  await ctl.load();

  const cb2 = document.querySelector<HTMLInputElement>("input[data-select-key='Ticket:2']")!;
  cb2.checked = true;
  cb2.dispatchEvent(event("change", {}, { bubbles: true }));

  // Start an in-flight ctl.act(), then click Mark selected -> batch MUST wait until single finishes.
  const singleDone = ctl.act({ action: "read_tab", tab: "mine" });
  document.querySelector<HTMLButtonElement>(".glpi-rt-mark-selected")!.click();
  await tick();
  assert.deepEqual(order, ["single:start"], "batch waits behind in-flight ctl.act()");
  releaseSingle();
  await singleDone;
  await tick();
  await tick();
  assert.deepEqual(order, ["single:start", "single:end", "batch:Ticket:2"]);
  assert.equal(ctl.list?.counts.all, 0, "final state reflects batch commit, not older single act()");
});
