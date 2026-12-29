import assert from "node:assert/strict";
import { test } from "node:test";

import { Bell, eventIcon, InboxController, setTabBadge, tabBadgeEnabled } from "../src/bell.ts";
import { type InboxApi, type InboxItem, type InboxList, LABELS, type Preferences } from "../src/inbox.ts";
import { soundDistinct, type SoundKind, soundVolume } from "../src/sound.ts";
import { TabCoordinator } from "../src/tabs.ts";
import { event, page, tick } from "./dom.ts";

// The bell's DOM code, in a DOM without a browser (linkedom). End-to-end tests check it in
// GLPI; these check its logic in milliseconds.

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
  return { id: 1, key: "Ticket:1", event: "commented", channel: "direct", detail: null, is_read: false, actor: 7, date: "2026-11-24 10:00:00", ts: Date.now() / 1000 - 30, queue: "mine", ...p };
}

function list(items: InboxItem[], extra: Partial<InboxList> = {}): InboxList {
  const objects: InboxList["objects"] = {};
  for (const i of items) objects[i.key] = { type: "Ticket", id: Number(i.key.split(":")[1]), title: `T${i.key}`, url: `/front/ticket.form.php?id=${i.key.split(":")[1]}`, status: 2 };
  const unread = items.filter((i) => !i.is_read).length;
  return { enabled: true, items, objects, users: { "7": "Alice" }, counts: { all: unread } as InboxList["counts"], preferences: { ...prefs }, can_see_others: false, ...extra };
}

/** A fake API: what the bell asked for, and the list it answers with (optionally late). */
function fakeApi(initial: InboxList) {
  const calls: { method: string; body?: unknown }[] = [];
  let current = initial;
  let gate: Promise<void> | null = null;
  let assignGate: Promise<void> | null = null;
  let saveGate: Promise<void> | null = null;
  let assignResult: { ok: boolean; message: string } | null = { ok: true, message: "" };
  const api = {
    list: async () => {
      calls.push({ method: "list" });
      if (gate) await gate;
      return current;
    },
    act: async (body: Record<string, unknown>) => (calls.push({ method: "act", body }), current),
    savePreferences: async (p: Partial<Preferences>) => {
      calls.push({ method: "savePreferences", body: p });
      if (saveGate) await saveGate;
      return { preferences: { ...prefs, ...p } as Preferences };
    },
    assign: async (key: string) => {
      calls.push({ method: "assign", body: key });
      if (assignGate) await assignGate;
      return assignResult;
    },
  };
  return {
    api: api as unknown as InboxApi,
    calls,
    set: (l: InboxList) => (current = l),
    setAssignResult: (r: { ok: boolean; message: string } | null) => (assignResult = r),
    /** The next list requests wait until the returned function is called. */
    hold: () => {
      let open!: () => void;
      gate = new Promise((r) => (open = r));
      return () => ((gate = null), open());
    },
    holdAssign: () => {
      let open!: () => void;
      assignGate = new Promise((r) => (open = r));
      return () => ((assignGate = null), open());
    },
    holdSave: () => {
      let open!: () => void;
      saveGate = new Promise((r) => (open = r));
      return () => ((saveGate = null), open());
    },
  };
}

function bell(l: InboxList) {
  const { document } = page();
  const fake = fakeApi(l);
  const ctl = new InboxController(fake.api);
  const gone: string[] = [];
  let rings = 0;
  const b = new Bell({ doc: document, ctl, api: fake.api, t: en, rootDoc: "", ring: () => rings++, go: (url) => gone.push(url) });
  const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector(sel) as T | null;
  return { b, ctl, fake, document, gone, $, rings: () => rings };
}

/** Chooses an option as a user would (linkedom has no select.value setter), then "change". */
function choose(select: HTMLSelectElement, value: string) {
  for (const o of Array.from(select.querySelectorAll("option"))) o.toggleAttribute("selected", o.getAttribute("value") === value);
  select.dispatchEvent(event("change", {}, { bubbles: true }));
}

test("badge: hidden at zero, the count, 99+ beyond; the name says what is shown", async () => {
  const { ctl, $ } = bell(list([]));
  await ctl.load();
  const badge = $(".glpi-rt-bell-badge")!;
  assert.equal(badge.hidden, true);
  assert.equal($(".glpi-rt-bell-button .glpi-rt-sr")!.textContent, "Notifications");

  const items = Array.from({ length: 3 }, (_, i) => item({ id: i + 1, key: `Ticket:${i + 1}` }));
  const c = bell(list(items));
  await c.ctl.load();
  assert.equal(c.$(".glpi-rt-bell-badge")!.hidden, false);
  assert.equal(c.$(".glpi-rt-bell-badge")!.textContent, "3");
  assert.ok(c.$(".glpi-rt-bell-button")!.getAttribute("aria-label") === null, "named by its content, no aria-label");

  const many = bell(list([item({})], { counts: { all: 150 } as InboxList["counts"] }));
  await many.ctl.load();
  assert.equal(many.$(".glpi-rt-bell-badge")!.textContent, "99+");
});

test("open, close, Escape; aria-expanded follows", async () => {
  const { b, ctl, document, $ } = bell(list([item({})]));
  await ctl.load();
  const panel = $(".glpi-rt-bell-panel")!;
  assert.equal(panel.hidden, true);
  ($(".glpi-rt-bell-button") as HTMLElement).click();
  assert.equal(panel.hidden, false);
  assert.equal($(".glpi-rt-bell-button")!.getAttribute("aria-expanded"), "true");
  document.dispatchEvent(event("keydown", { key: "Escape" }));
  assert.equal(panel.hidden, true);
  assert.equal($(".glpi-rt-bell-button")!.getAttribute("aria-expanded"), "false");
  b.toggle(true);
  assert.equal(panel.hidden, false);
});

test("rows: unread groups per item, the empty text otherwise, tabs filter", async () => {
  const { ctl, document, $ } = bell(list([item({ id: 1, key: "Ticket:1", queue: "mine" }), item({ id: 2, key: "Ticket:2", queue: "team" }), item({ id: 3, key: "Ticket:3", is_read: true })]));
  await ctl.load();
  const keys = () => [...document.querySelectorAll(".glpi-rt-n")].map((r) => r.getAttribute("data-key"));
  assert.deepEqual(keys().sort((a, b) => String(a).localeCompare(String(b))), ["Ticket:1", "Ticket:2"], "read ones hidden");
  assert.match($(".glpi-rt-n[data-key='Ticket:1'] .glpi-rt-n-title")!.textContent!, /#1 TTicket:1/);
  assert.match($(".glpi-rt-n[data-key='Ticket:1'] .glpi-rt-n-meta")!.textContent!, /Alice.*just now/);

  ($(".glpi-rt-tab[data-tab='team']") as HTMLElement).click();
  assert.deepEqual(keys(), ["Ticket:2"]);
  assert.equal($(".glpi-rt-tab[data-tab='team']")!.getAttribute("aria-selected"), "true");
  ($(".glpi-rt-tab[data-tab='new']") as HTMLElement).click();
  assert.deepEqual(keys(), []);
  assert.equal($(".glpi-rt-empty")!.textContent, en.empty);
});

test("row actions: read, unread, open (read then go), mark the tab read", async () => {
  const { ctl, fake, gone, $ } = bell(list([item({ id: 1, key: "Ticket:1" })]));
  await ctl.load();
  ($(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.read}']`) as HTMLElement).click();
  await tick();
  assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "read_item", item: "Ticket:1" } });

  fake.set(list([item({ id: 5, key: "Ticket:1", is_read: true })]));
  ctl.withRead = true;
  await ctl.load();
  ($(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.unread}']`) as HTMLElement).click();
  await tick();
  assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "unread", id: 5 } });

  ($(".glpi-rt-n[data-key='Ticket:1'] .glpi-rt-n-title") as HTMLElement).click();
  await tick();
  await tick();
  assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "read_item", item: "Ticket:1" } });
  assert.deepEqual(gone, ["/front/ticket.form.php?id=1"]);

  ($(".glpi-rt-bell-foot .btn") as HTMLElement).click();
  await tick();
  assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "read_tab", tab: "all" } });
});

test("assume: only on new items GLPI lets the user take, then the list is reloaded", async () => {
  const l = list([item({ id: 1, key: "Ticket:1", queue: "new" }), item({ id: 2, key: "Ticket:2", queue: "new" })]);
  l.objects["Ticket:1"].can_assign = true;
  const { ctl, fake, $ } = bell(l);
  await ctl.load();
  assert.ok($(`.glpi-rt-n[data-key='Ticket:2'] button[aria-label='${en.assume}']`) === null);
  ($(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.assume}']`) as HTMLElement).click();
  await tick();
  await tick();
  assert.deepEqual(fake.calls.slice(-2), [{ method: "assign", body: "Ticket:1" }, { method: "list" }]);
});

test("preferences asked for before the list arrived open once it has (#14)", async () => {
  const { ctl, fake, $ } = bell(list([item({})]));
  const release = fake.hold(); // a slow GLPI: the first list is late
  const first = ctl.load();
  ($(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  assert.ok($(".glpi-rt-prefs") === null, "not before the list");
  release();
  await first;
  await tick();
  await tick();
  assert.ok($(".glpi-rt-prefs"), "the preferences opened");
});

test("preferences: shown as saved, sent as edited, then the list is reloaded", async () => {
  const { ctl, fake, $ } = bell(list([item({})]));
  await ctl.load();
  ($(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  const box = $<HTMLInputElement>(".glpi-rt-prefs input[name='sound_ended']")!;
  assert.equal(box.checked, false);
  box.checked = true;
  const form = $<HTMLFormElement>(".glpi-rt-prefs")!;
  form.dispatchEvent(event("submit", {}, { cancelable: true }));
  await tick();
  await tick();
  const saved = fake.calls.find((c) => c.method === "savePreferences")!.body as Record<string, unknown>;
  assert.equal(saved.sound_ended, true);
  assert.equal(saved.sound_enabled, true);
  assert.equal(saved.update_message_style, "priority");
  assert.equal(fake.calls.at(-1)!.method, "list");
  assert.ok($(".glpi-rt-overlay") === null, "closed after saving");
});

test("preferences: shared reading, for technicians only", async () => {
  const { ctl, fake, $ } = bell(list([item({})]));
  await ctl.load();
  ($(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  const box = $<HTMLInputElement>(".glpi-rt-prefs input[name='shared_read']");
  assert.ok(box !== null, "offered to technicians");
  assert.equal(box!.checked, false, "per user unless chosen");
  box!.checked = true;
  $<HTMLFormElement>(".glpi-rt-prefs")!.dispatchEvent(event("submit", {}, { cancelable: true }));
  await tick();
  await tick();
  assert.equal((fake.calls.find((c) => c.method === "savePreferences")!.body as Record<string, unknown>).shared_read, true);

  const self = list([item({})]);
  self.interface = "helpdesk";
  const h = bell(self);
  await h.ctl.load();
  (h.$(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  assert.ok(h.$(".glpi-rt-prefs") !== null && h.$(".glpi-rt-prefs input[name='shared_read']") === null, "not in self-service: nothing to share");
});

test("preferences: when to be warned of a ticket's time to resolve", async () => {
  const l = list([item({})]);
  l.preferences = { ...l.preferences, sla_alert: "240" };
  const { ctl, fake, $ } = bell(l);
  await ctl.load();
  ($(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  const select = $<HTMLSelectElement>(".glpi-rt-prefs select[name='sla_alert']");
  assert.ok(select !== null, "the setting is there");
  assert.deepEqual([...select!.querySelectorAll("option")].map((o) => o.getAttribute("value")), ["0", "30", "60", "240"]);
  assert.equal(select!.value, "240", "shown as saved");
  $<HTMLFormElement>(".glpi-rt-prefs")!.dispatchEvent(event("submit", {}, { cancelable: true }));
  await tick();
  assert.equal((fake.calls.find((c) => c.method === "savePreferences")!.body as Record<string, unknown>).sla_alert, "240");
});

/** The bell in GLPI's header (`body > div.page > header > div`, next to the search bar). */
function docked() {
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div class="page"><header><div class="hdr">
    <div class="ms-lg-auto search-wrap"><form role="search"><input></form></div></div></header><main id="outside">x</main></div></body></html>`);
  const fake = fakeApi(list([item({ id: 1, key: "Ticket:1", queue: "mine" }), item({ id: 2, key: "Ticket:2", queue: "team" })]));
  const ctl = new InboxController(fake.api);
  let rings = 0;
  new Bell({ doc: document, ctl, api: fake.api, t: en, rootDoc: "", ring: () => rings++, go: () => {} });
  return { document, ctl, fake, rings: () => rings };
}

test("docked in GLPI's header, left of the search; a click elsewhere closes it", async () => {
  const { document, ctl } = docked();
  await ctl.load();
  const root = document.querySelector(".glpi-rt-bell")!;
  assert.equal(root.classList.contains("is-docked"), true);
  assert.equal(root.nextElementSibling?.classList.contains("search-wrap"), true, "just before the search bar");
  assert.equal(root.classList.contains("ms-lg-auto") && document.querySelector(".search-wrap")!.classList.contains("ms-lg-0"), true, "takes over the push to the right");
  (document.querySelector(".glpi-rt-bell-button") as HTMLElement).click();
  const panel = document.querySelector<HTMLElement>(".glpi-rt-bell-panel")!;
  assert.equal(panel.hidden, false);
  document.getElementById("outside")!.dispatchEvent(event("click", {}, { bubbles: true }));
  assert.equal(panel.hidden, true, "closed by a click outside");
});

test("horizontal layout: docked in the bar under the header, left of the search", async () => {
  // GLPI's horizontal menu: the dark header holds the menu, the search is in the secondary bar.
  const { document } = page(`<!doctype html><html lang="en"><head></head><body class="horizontal-layout"><div class="page">
    <header><div class="hdr"><nav id="navbar-menu"></nav><div class="user"></div></div></header>
    <div class="navbar secondary-bar"><div class="container-fluid"><ol class="breadcrumb"></ol>
    <div class="ms-md-auto search-wrap"><form role="search"><input></form></div></div></div>
    <main id="outside">x</main></div></body></html>`);
  const fake = fakeApi(list([item({})]));
  new Bell({ doc: document, ctl: new InboxController(fake.api), api: fake.api, t: en, rootDoc: "", ring: () => {}, go: () => {} });
  const root = document.querySelector(".glpi-rt-bell")!;
  assert.equal(root.classList.contains("is-docked"), true);
  assert.equal(root.parentElement?.parentElement?.classList.contains("secondary-bar"), true, "in the bar under the header");
  assert.equal(root.nextElementSibling?.classList.contains("search-wrap"), true, "just before the search bar");
  assert.equal(root.classList.contains("ms-md-auto") && document.querySelector(".search-wrap")!.classList.contains("ms-md-0"), true, "takes over the push to the right");
});

test("global search off, vertical menu: in the header, left of the user menu", async () => {
  // GLPI keeps the search's wrapper (with its push to the right), empty.
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div class="page"><header><div class="hdr">
    <ol class="breadcrumb"></ol>
    <div class="ms-lg-auto d-none d-lg-block search-wrap">
    </div>
    <div class="ms-md-4 d-none d-lg-block user-wrap"><div class="btn-group"><div class="navbar-nav user-menu"></div></div></div>
    </div></header><main>x</main></div></body></html>`);
  const fake = fakeApi(list([item({})]));
  new Bell({ doc: document, ctl: new InboxController(fake.api), api: fake.api, t: en, rootDoc: "", ring: () => {}, go: () => {} });
  const root = document.querySelector(".glpi-rt-bell")!;
  assert.equal(root.classList.contains("is-docked"), true);
  assert.equal(root.nextElementSibling?.classList.contains("user-wrap"), true, "just before the user menu");
  assert.equal(root.classList.contains("ms-auto") && document.querySelector(".search-wrap")!.classList.contains("ms-lg-0"), true, "takes over the push to the right");
});

test("global search off, horizontal menu: in the header, left of the user menu shown on large screens", async () => {
  // No search in the bar under the header; the user menu is twice in the header (small and large screens).
  const { document } = page(`<!doctype html><html lang="en"><head></head><body class="horizontal-layout"><div class="page">
    <header><div class="hdr"><a class="navbar-brand"></a>
    <div class="d-lg-none user-small"><div class="btn-group"><div class="navbar-nav user-menu"></div></div></div>
    <nav id="navbar-menu" class="collapse navbar-collapse"></nav>
    <div class="ms-md-4 d-none d-lg-block user-wrap"><div class="btn-group"><div class="navbar-nav user-menu"></div></div></div></div></header>
    <div class="navbar secondary-bar"><div class="container-fluid"><ol class="breadcrumb"></ol>
    <div class="ms-md-auto d-none d-md-block search-wrap"></div></div></div>
    <main>x</main></div></body></html>`);
  const fake = fakeApi(list([item({})]));
  new Bell({ doc: document, ctl: new InboxController(fake.api), api: fake.api, t: en, rootDoc: "", ring: () => {}, go: () => {} });
  const root = document.querySelector(".glpi-rt-bell")!;
  assert.equal(root.classList.contains("is-docked"), true);
  assert.equal(root.parentElement?.parentElement?.tagName, "HEADER", "in the header");
  assert.equal(root.nextElementSibling?.classList.contains("user-wrap"), true, "just before the user menu of large screens");
});

test("global search off, horizontal menu, small screen: left of the user menu shown, before the menu", async () => {
  // Below GLPI's lg breakpoint, the user menu of large screens is hidden (d-none d-lg-block).
  const { document } = page(`<!doctype html><html lang="en"><head></head><body class="horizontal-layout"><div class="page">
    <header class="navbar-dark"><div class="hdr"><a class="navbar-brand"></a>
    <div class="d-lg-none user-small"><div class="btn-group"><div class="navbar-nav user-menu"></div></div></div>
    <nav id="navbar-menu" class="collapse navbar-collapse"></nav>
    <div class="ms-md-4 d-none d-lg-block user-wrap"><div class="btn-group"><div class="navbar-nav user-menu"></div></div></div></div></header>
    <main>x</main></div></body></html>`);
  // The test DOM computes no style: what a browser below 992px would.
  (document.defaultView as unknown as { getComputedStyle: (e: Element) => { display: string } }).getComputedStyle = (e) => ({ display: e.classList.contains("user-wrap") ? "none" : "block" });
  const fake = fakeApi(list([item({})]));
  new Bell({ doc: document, ctl: new InboxController(fake.api), api: fake.api, t: en, rootDoc: "", ring: () => {}, go: () => {} });
  const root = document.querySelector(".glpi-rt-bell")!;
  assert.equal(root.classList.contains("is-docked"), true);
  assert.equal(root.nextElementSibling?.classList.contains("user-small"), true, "just before the user menu shown, not after the menu");
});

test("no GLPI header: floating; minimized, remembered", async () => {
  const { ctl, $ } = bell(list([item({})]));
  await ctl.load();
  assert.equal($(".glpi-rt-bell")!.classList.contains("is-docked"), false);
  ($(".glpi-rt-bell-button") as HTMLElement).click();
  ($(".glpi-rt-minimize") as HTMLElement).click();
  assert.equal($(".glpi-rt-bell")!.classList.contains("is-minimized"), true);
  assert.equal($<HTMLElement>(".glpi-rt-bell-panel")!.hidden, true);
  ($(".glpi-rt-bell-button") as HTMLElement).click();
  assert.equal($(".glpi-rt-bell")!.classList.contains("is-minimized"), false, "opening restores it");
});

test("tabs: arrows, Home and End move between them (WAI-ARIA)", async () => {
  const { ctl, document } = bell(list([item({ id: 1, key: "Ticket:1", queue: "mine" })]));
  await ctl.load();
  const tabs = () => Array.from(document.querySelectorAll<HTMLElement>(".glpi-rt-tab"));
  const selected = () => tabs().find((t) => t.getAttribute("aria-selected") === "true")?.dataset.tab;
  const key = (k: string) => {
    const e = event("keydown", { key: k }, { bubbles: true, cancelable: true });
    tabs().find((t) => t.getAttribute("aria-selected") === "true")!.dispatchEvent(e);
    return e;
  };
  assert.equal(selected(), "all");
  assert.equal(key("ArrowRight").defaultPrevented, true);
  assert.equal(selected(), "new");
  key("ArrowLeft");
  assert.equal(selected(), "all");
  key("ArrowLeft");
  assert.equal(selected(), "closed", "wraps around");
  key("Home");
  assert.equal(selected(), "all");
  key("End");
  assert.equal(selected(), "closed");
  assert.equal(key("a").defaultPrevented, false, "other keys: nothing");
});

test("show read ones; several events of an item unfold; a new notification rings", async () => {
  const { ctl, fake, $ } = bell(list([item({ id: 1, key: "Ticket:1", event: "commented" }), item({ id: 2, key: "Ticket:1", event: "assigned", ts: Date.now() / 1000 - 90 })]));
  await ctl.load();
  const sub = $<HTMLElement>(".glpi-rt-n-sub")!;
  const toggle = $<HTMLElement>(".glpi-rt-n-text button")!;
  assert.equal(sub.hidden, true);
  assert.equal(sub.querySelectorAll("li").length, 2);
  assert.equal(toggle.classList.contains("glpi-rt-sub-toggle"), true);
  assert.equal(toggle.textContent, "2");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("title"), en.showEvents(2));
  assert.equal(toggle.getAttribute("aria-label"), en.showEvents(2));
  toggle.click();
  assert.equal(sub.hidden, false, "unfolded");
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(toggle.getAttribute("title"), en.hideEvents(2));
  assert.equal(toggle.getAttribute("aria-label"), en.hideEvents(2));
  toggle.click();
  assert.equal(sub.hidden, true, "collapsed again");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("title"), en.showEvents(2));
  const box = $<HTMLInputElement>(".glpi-rt-bell-foot input[type=checkbox]")!;
  box.checked = true;
  box.dispatchEvent(event("change", {}, { bubbles: true }));
  await tick();
  assert.equal(ctl.withRead, true);
  assert.equal(fake.calls.at(-1)?.method, "list", "reloaded with the read ones");
});

test("observed and requested tabs: filter items, show counts, mark tab read, sound preferences", async () => {
  const l = list(
    [
      item({ id: 1, key: "Ticket:1", queue: "observed", roles: ["observer"] }),
      item({ id: 2, key: "Ticket:2", queue: "team", roles: ["observer"] }),
      item({ id: 3, key: "Ticket:3", queue: "new", roles: ["requester"] }),
      item({ id: 4, key: "Ticket:4", queue: "mine" }),
    ],
    { counts: { all: 4, new: 1, mine: 1, team: 1, observed: 2, requested: 1 } as InboxList["counts"] },
  );
  const { ctl, fake, document, $ } = bell(l);
  await ctl.load();
  const keys = () => [...document.querySelectorAll(".glpi-rt-n")].map((r) => r.getAttribute("data-key"));

  assert.equal($(".glpi-rt-tab[data-tab='observed'] .glpi-rt-count")?.textContent, "2");
  assert.equal($(".glpi-rt-tab[data-tab='requested'] .glpi-rt-count")?.textContent, "1");

  ($(".glpi-rt-tab[data-tab='observed']") as HTMLElement).click();
  assert.deepEqual(keys().sort((a, b) => String(a).localeCompare(String(b))), ["Ticket:1", "Ticket:2"]);
  ($(".glpi-rt-bell-foot .btn") as HTMLElement).click();
  await tick();
  assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "read_tab", tab: "observed" } });

  ($(".glpi-rt-tab[data-tab='requested']") as HTMLElement).click();
  assert.deepEqual(keys(), ["Ticket:3"]);
  ($(".glpi-rt-bell-foot .btn") as HTMLElement).click();
  await tick();
  assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "read_tab", tab: "requested" } });

  ($(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  assert.ok($(".glpi-rt-prefs input[name='sound_observed']") !== null);
  assert.ok($(".glpi-rt-prefs input[name='sound_requested']") !== null);
});

test("a new notification rings the bell", async () => {
  const { ctl, fake, rings } = docked();
  await ctl.load();
  fake.set(list([item({ id: 1, key: "Ticket:1" }), item({ id: 2, key: "Ticket:2", queue: "team" }), item({ id: 3, key: "Ticket:3" })]));
  ctl.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await tick();
  assert.equal(rings(), 1);
});

test("tooltips: tabs, contextual mark-all, view-all and assume hints", async () => {
  const l = list([item({ id: 1, key: "Ticket:1", queue: "new" })], { can_see_others: true });
  l.objects["Ticket:1"].can_assign = true;
  const { ctl, document, $ } = bell(l);
  await ctl.load();

  const tabEls = [...document.querySelectorAll<HTMLElement>(".glpi-rt-tab")];
  assert.ok(tabEls.length > 0);
  for (const el of tabEls) {
    const tab = el.dataset.tab as keyof typeof en.tabHints;
    assert.equal(el.getAttribute("title"), en.tabHints[tab], `tab ${tab} has hint`);
  }

  const markAll = $(".glpi-rt-bell-foot .btn")!;
  assert.equal(markAll.getAttribute("title"), en.markAllHint, "all tab: global hint");
  ($(".glpi-rt-tab[data-tab='team']") as HTMLElement).click();
  assert.equal(markAll.getAttribute("title"), en.markTabHint(en.tabs.team), "team tab: contextual hint");
  ($(".glpi-rt-tab[data-tab='all']") as HTMLElement).click();
  assert.equal(markAll.getAttribute("title"), en.markAllHint, "back to all tab");

  assert.equal($(".glpi-rt-view-all")!.getAttribute("title"), en.viewAllHint);
  const assume = $(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!;
  assert.equal(assume.getAttribute("title"), en.assumeHint);
});

test("preferences UX: live grouping preview, sound toggle & test button, resolved/closed style disable", async () => {
  const l = list([item({})]);
  l.preferences = { ...prefs, sound_enabled: false, show_resolved: false, show_closed: false };
  const { ctl, $, document, rings } = bell(l);
  await ctl.load();
  ($(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();

  // Live grouping preview updates dynamically on select change.
  const styleSelect = $<HTMLSelectElement>(".glpi-rt-prefs select[name='update_message_style']")!;
  const preview = $(".glpi-rt-prefs-preview")!;
  assert.match(preview.textContent ?? "", /#1248/);
  assert.equal($(".glpi-rt-prefs-preview-text")!.textContent, en.events.commented);
  choose(styleSelect, "combined");
  assert.equal($(".glpi-rt-prefs-preview-text")!.textContent, `${en.events.commented} + ${en.fields.priority}`);
  choose(styleSelect, "multiple");
  assert.equal($(".glpi-rt-prefs-preview-text")!.textContent, en.updates(3));

  // Sound queue checkboxes start disabled when sound_enabled is false, and enable when toggled on.
  const soundEnabled = $<HTMLInputElement>(".glpi-rt-prefs input[name='sound_enabled']")!;
  const soundSub = $(".glpi-rt-prefs-sub")!;
  const soundQueues = [...soundSub.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
  assert.ok(soundQueues.length > 0);
  assert.equal(soundSub.classList.contains("is-disabled"), true);
  assert.equal(soundQueues.every((c) => c.disabled), true);
  soundEnabled.click();
  assert.equal(soundSub.classList.contains("is-disabled"), false);
  assert.equal(soundQueues.every((c) => !c.disabled), true);
  soundEnabled.click();
  assert.equal(soundQueues.every((c) => c.disabled), true);

  // Test sound button invokes ring callback.
  const testSoundBtn = $<HTMLElement>(".glpi-rt-sound-test")!;
  assert.ok(testSoundBtn !== null);
  testSoundBtn.click();
  assert.equal(rings(), 1);

  // resolved_closed_style select starts disabled when both show_resolved and show_closed are false.
  const showResolved = $<HTMLInputElement>(".glpi-rt-prefs input[name='show_resolved']")!;
  const showClosed = $<HTMLInputElement>(".glpi-rt-prefs input[name='show_closed']")!;
  const endedStyle = $<HTMLSelectElement>(".glpi-rt-prefs select[name='resolved_closed_style']")!;
  assert.equal(endedStyle.disabled, true, "disabled when both off");
  showResolved.click();
  assert.equal(endedStyle.disabled, false, "enabled when show_resolved on");
  showResolved.click();
  assert.equal(endedStyle.disabled, true, "disabled again when both off");
  showClosed.click();
  assert.equal(endedStyle.disabled, false, "enabled when show_closed on");

  // Helper texts exist for receive table, shared reading, grouping style, and ended tabs.
  assert.ok(document.querySelectorAll(".glpi-rt-prefs .glpi-rt-help").length >= 4);

  // Dialog layout: pinned header with close button, scrollable body with two-column grid + queue grid,
  // and pinned footer buttons outside the scrollable body so Save/Cancel never scroll out of view.
  const head = $(".glpi-rt-prefs > .glpi-rt-prefs-head");
  const body = $(".glpi-rt-prefs > .glpi-rt-prefs-body");
  const buttons = $(".glpi-rt-prefs > .glpi-rt-buttons");
  assert.ok(head !== null, "preferences dialog has a dedicated header");
  assert.ok(body !== null, "preferences dialog has a dedicated scrollable body");
  assert.ok(buttons !== null, "preferences dialog keeps action buttons pinned outside scrollable body");
  assert.ok(body!.querySelector(".glpi-rt-prefs-grid") !== null, "technician preferences use multi-column grid");
  assert.ok(body!.querySelector(".glpi-rt-prefs-queues") !== null, "sound queue checkboxes use compact grid");
  assert.equal($(".glpi-rt-prefs")!.classList.contains("is-compact"), false, "technician dialog uses wide layout");
  const closeBtn = head!.querySelector<HTMLButtonElement>(`button[aria-label='${en.close}']`);
  assert.ok(closeBtn !== null, "header includes a close button");
  closeBtn!.click();
  assert.equal($(".glpi-rt-overlay"), null, "header close button closes preferences dialog");

  // Helpdesk (self-service) uses compact single-column modal width.
  const selfList = list([item({})]);
  selfList.interface = "helpdesk";
  const h = bell(selfList);
  await h.ctl.load();
  (h.$(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  assert.equal(h.$(".glpi-rt-prefs")!.classList.contains("is-compact"), true, "helpdesk preferences use compact layout");
});

test("notification links respect Ctrl/Cmd/Shift/Alt clicks and middle-click while marking read", async () => {
  const { ctl, fake, gone, $ } = bell(list([item({ id: 1, key: "Ticket:1" })]));
  await ctl.load();
  const link = () => $(".glpi-rt-n[data-key='Ticket:1'] .glpi-rt-n-title")!;

  for (const mod of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
    const before = fake.calls.length;
    const ev = event("click", { button: 0, ...mod }, { bubbles: true, cancelable: true });
    link().dispatchEvent(ev);
    await tick();
    assert.equal(ev.defaultPrevented, false, `modified click (${Object.keys(mod)[0]}) does not preventDefault`);
    assert.deepEqual(gone, [], "browser opens new tab/window natively");
    assert.deepEqual(fake.calls.slice(before), [{ method: "act", body: { action: "read_item", item: "Ticket:1" } }]);
  }

  // Middle mouse button (auxclick button === 1) marks read without navigating.
  const beforeMid = fake.calls.length;
  const mid = event("auxclick", { button: 1 }, { bubbles: true, cancelable: true });
  link().dispatchEvent(mid);
  await tick();
  assert.equal(mid.defaultPrevented, false);
  assert.deepEqual(gone, []);
  assert.deepEqual(fake.calls.slice(beforeMid), [{ method: "act", body: { action: "read_item", item: "Ticket:1" } }]);

  // Right-click (auxclick button === 2) does not mark read.
  const beforeRight = fake.calls.length;
  link().dispatchEvent(event("auxclick", { button: 2 }, { bubbles: true, cancelable: true }));
  await tick();
  assert.equal(fake.calls.length, beforeRight, "right-click ignored");
});

test("assume feedback: disables button while pending, shows success or warning notice", async () => {
  const l = list([item({ id: 1, key: "Ticket:1", queue: "new" })]);
  l.objects["Ticket:1"].can_assign = true;
  const { ctl, fake, $ } = bell(l);
  await ctl.load();

  const notice = $(".glpi-rt-bell-notice")!;
  assert.equal(notice.hidden, true);
  assert.equal(notice.getAttribute("role"), "status");
  assert.equal(notice.getAttribute("aria-live"), "polite");

  // Pending state disables button, then success shows assumed notice.
  const release = fake.holdAssign();
  const btn = $<HTMLButtonElement>(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!;
  btn.click();
  assert.equal(btn.disabled, true, "disabled while request runs");
  release();
  await tick();
  await tick();
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains("is-error"), false);
  assert.equal(notice.textContent, en.assumed);

  // Error with server message shows warning style with server message.
  fake.setAssignResult({ ok: false, message: "No permission" });
  $<HTMLButtonElement>(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!.click();
  await tick();
  await tick();
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains("is-error"), true);
  assert.equal(notice.textContent, "No permission");

  // Error without message (or null response) falls back to assumeFailed.
  fake.setAssignResult(null);
  $<HTMLButtonElement>(`.glpi-rt-n[data-key='Ticket:1'] button[aria-label='${en.assume}']`)!.click();
  await tick();
  await tick();
  assert.equal(notice.hidden, false);
  assert.equal(notice.classList.contains("is-error"), true);
  assert.equal(notice.textContent, en.assumeFailed);
});

test("header mute button toggles sound_enabled in 1 click with optimistic UI", async () => {
  const l = list([item({})]);
  const { ctl, fake, $ } = bell(l);
  const mute = $<HTMLButtonElement>(".glpi-rt-mute")!;
  assert.equal(mute.hidden, true, "hidden before first list arrives");

  await ctl.load();
  assert.equal(mute.hidden, false, "visible once loaded");
  assert.equal(mute.getAttribute("aria-pressed"), "false");
  assert.equal(mute.getAttribute("aria-label"), en.muteSound);
  assert.equal(mute.getAttribute("title"), en.muteSound);
  assert.ok(mute.querySelector(".ti-volume") !== null);

  // Optimistic update while savePreferences is in flight.
  const release = fake.holdSave();
  const mutedList = list([item({})]);
  mutedList.preferences.sound_enabled = false;
  fake.set(mutedList);
  mute.click();
  assert.equal(mute.disabled, true, "disabled while saving");
  assert.equal(mute.getAttribute("aria-pressed"), "true", "optimistically muted");
  assert.equal(mute.getAttribute("aria-label"), en.unmuteSound);
  assert.ok(mute.querySelector(".ti-volume-off") !== null);
  release();
  await tick();
  await tick();
  assert.equal(mute.disabled, false);
  assert.deepEqual(fake.calls.slice(-2), [
    { method: "savePreferences", body: { sound_enabled: false } },
    { method: "list" },
  ]);
  assert.equal(mute.getAttribute("aria-pressed"), "true");

  // Click again to unmute.
  const unmutedList = list([item({})]);
  unmutedList.preferences.sound_enabled = true;
  fake.set(unmutedList);
  mute.click();
  await tick();
  await tick();
  assert.deepEqual(fake.calls.slice(-2), [
    { method: "savePreferences", body: { sound_enabled: true } },
    { method: "list" },
  ]);
  assert.equal(mute.getAttribute("aria-pressed"), "false");
  assert.ok(mute.querySelector(".ti-volume") !== null);
});

test("quick-search filters bell notifications live and Escape clears then hides without closing panel", async () => {
  const l = list([
    item({ id: 1, key: "Ticket:10", actor: 7, event: "commented" }),
    item({ id: 2, key: "Ticket:20", actor: 8, event: "solution" }),
  ]);
  l.users = { "7": "Alice", "8": "Bob" };
  l.objects["Ticket:10"] = { ...l.objects["Ticket:10"], title: "VPN access down", entity: "Paris" };
  l.objects["Ticket:20"] = { ...l.objects["Ticket:20"], title: "Printer paper jam", entity: "Lyon" };
  const { b, ctl, document, $ } = bell(l);
  await ctl.load();
  b.toggle(true);

  const panel = $(".glpi-rt-bell-panel")!;
  const toggle = $<HTMLButtonElement>(".glpi-rt-search-toggle")!;
  const bar = $(".glpi-rt-bell-search")!;
  const input = $<HTMLInputElement>(".glpi-rt-bell-search input[type='search']")!;
  const clear = $<HTMLButtonElement>(".glpi-rt-bell-search .glpi-rt-search-clear")!;
  const keys = () => [...document.querySelectorAll(".glpi-rt-n")].map((r) => r.getAttribute("data-key"));

  assert.equal(bar.hidden, true);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");

  toggle.click();
  assert.equal(bar.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(clear.hidden, true);

  const type = (v: string) => {
    input.value = v;
    input.dispatchEvent(event("input", {}, { bubbles: true }));
  };

  type("#20");
  assert.deepEqual(keys(), ["Ticket:20"]);
  assert.equal(clear.hidden, false);

  type("vpn");
  assert.deepEqual(keys(), ["Ticket:10"]);

  type("lyon");
  assert.deepEqual(keys(), ["Ticket:20"]);

  type("bob");
  assert.deepEqual(keys(), ["Ticket:20"]);

  type("no-such-ticket");
  assert.deepEqual(keys(), []);
  assert.equal($(".glpi-rt-empty")!.textContent, en.noMatches);

  // Clear button restores rows.
  clear.click();
  assert.equal(input.value, "");
  assert.equal(clear.hidden, true);
  assert.equal(keys().length, 2);

  // Escape inside search input clears query first without closing search bar or panel.
  type("vpn");
  assert.deepEqual(keys(), ["Ticket:10"]);
  input.dispatchEvent(event("keydown", { key: "Escape" }, { bubbles: true, cancelable: true }));
  assert.equal(input.value, "", "first Escape clears query");
  assert.equal(bar.hidden, false, "search bar stays open");
  assert.equal(panel.hidden, false, "bell panel stays open");
  assert.equal(keys().length, 2);

  // Second Escape hides search bar without closing bell panel.
  input.dispatchEvent(event("keydown", { key: "Escape" }, { bubbles: true, cancelable: true }));
  assert.equal(bar.hidden, true, "second Escape hides search bar");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(panel.hidden, false, "bell panel still stays open");
});

test("priority visual cue: data-priority and badge on priority >= 4 only", async () => {
  const l = list([
    item({ id: 1, key: "Ticket:1" }),
    item({ id: 2, key: "Ticket:2" }),
    item({ id: 3, key: "Ticket:3" }),
    item({ id: 4, key: "Ticket:4" }),
  ]);
  l.objects["Ticket:1"] = { ...l.objects["Ticket:1"], priority: 3, priority_label: "Medium" };
  l.objects["Ticket:2"] = { ...l.objects["Ticket:2"], priority: 4, priority_label: "High" };
  l.objects["Ticket:3"] = { ...l.objects["Ticket:3"], priority: 5, priority_label: "Very high" };
  l.objects["Ticket:4"] = { ...l.objects["Ticket:4"], priority: 6, priority_label: "Major" };

  const { ctl, $ } = bell(l);
  await ctl.load();

  assert.equal($(".glpi-rt-n[data-key='Ticket:1']")!.getAttribute("data-priority"), null);
  assert.equal($(".glpi-rt-n[data-key='Ticket:1'] .glpi-rt-priority"), null);

  assert.equal($(".glpi-rt-n[data-key='Ticket:2']")!.getAttribute("data-priority"), "high");
  assert.equal($(".glpi-rt-n[data-key='Ticket:2'] .glpi-rt-n-meta .badge.glpi-rt-priority")!.textContent, "High");

  assert.equal($(".glpi-rt-n[data-key='Ticket:3']")!.getAttribute("data-priority"), "very-high");
  assert.equal($(".glpi-rt-n[data-key='Ticket:3'] .glpi-rt-n-meta .badge.glpi-rt-priority")!.textContent, "Very high");

  assert.equal($(".glpi-rt-n[data-key='Ticket:4']")!.getAttribute("data-priority"), "major");
  assert.equal($(".glpi-rt-n[data-key='Ticket:4'] .glpi-rt-n-meta .badge.glpi-rt-priority")!.textContent, "Major");
});

test("browser tab title badge and favicon unread dot, controlled by per-browser preference", async () => {
  const { document, window: win } = page(`<!doctype html><html lang="en"><head><title>GLPI - Tickets</title><link rel="icon" href="/pics/favicon.ico"></head><body></body></html>`);
  const store = new Map<string, string>();
  Object.defineProperty(win, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
  });
  // Mock Canvas 2D and Image so we verify favicon dot drawing & restore.
  const origCreate = document.createElement.bind(document);
  document.createElement = ((tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      (el as any).getContext = () => ({
        clearRect() {},
        drawImage() {},
        beginPath() {},
        arc() {},
        fill() {},
        stroke() {},
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 0,
      });
      (el as any).toDataURL = () => "data:image/png;base64,DOT";
    } else if (tag === "img") {
      Object.defineProperty(el, "src", {
        configurable: true,
        set() {
          (el as any).onload?.();
        },
      });
    }
    return el;
  }) as typeof document.createElement;

  assert.equal(tabBadgeEnabled(win), true, "enabled by default");

  const fake = fakeApi(list([item({ id: 1, key: "Ticket:1" }), item({ id: 2, key: "Ticket:2" })]));
  const ctl = new InboxController(fake.api);
  new Bell({ doc: document, ctl, api: fake.api, t: en, rootDoc: "", ring: () => {}, go: () => {} });
  await ctl.load();

  assert.equal(document.title, "(2) GLPI - Tickets");
  const link = document.querySelector<HTMLLinkElement>("link[rel='icon']")!;
  assert.equal(link.href, "data:image/png;base64,DOT", "favicon dot applied");

  // 99+ cap
  fake.set(list([item({})], { counts: { all: 120 } as InboxList["counts"] }));
  await ctl.load();
  assert.equal(document.title, "(99+) GLPI - Tickets");

  // Zero restores title and original favicon
  fake.set(list([], { counts: { all: 0 } as InboxList["counts"] }));
  await ctl.load();
  assert.equal(document.title, "GLPI - Tickets");
  assert.equal(link.href, "/pics/favicon.ico", "favicon restored when count hits 0");

  // Re-populate, then disable via preferences dialog -> applied immediately on save
  fake.set(list([item({ id: 1, key: "Ticket:1" })]));
  await ctl.load();
  assert.equal(document.title, "(1) GLPI - Tickets");
  (document.querySelector(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  const tabCb = document.querySelector<HTMLInputElement>(".glpi-rt-prefs input[data-tab-badge='1']")!;
  assert.equal(tabCb.checked, true);
  tabCb.checked = false;
  document.querySelector<HTMLFormElement>(".glpi-rt-prefs")!.dispatchEvent(event("submit", {}, { cancelable: true }));
  await tick();
  await tick();
  assert.equal(tabBadgeEnabled(win), false);
  assert.equal(document.title, "GLPI - Tickets", "restored immediately after saving prefs");
  assert.equal(link.href, "/pics/favicon.ico");
  setTabBadge(true, win);
  assert.equal(tabBadgeEnabled(win), true);
});

test("distinct ring kinds and sound volume/distinct preferences with force-play test button", async () => {
  const { document, window: win } = page();
  const store = new Map<string, string>();
  Object.defineProperty(win, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
  });
  const fake = fakeApi(list([item({ id: 1, key: "Ticket:1" })]));
  const ctl = new InboxController(fake.api);
  const ringCalls: Array<{ kind: SoundKind | undefined; opts: { force?: boolean; volume?: number } | undefined }> = [];
  new Bell({
    doc: document,
    ctl,
    api: fake.api,
    t: en,
    rootDoc: "",
    ring: (kind, opts) => ringCalls.push({ kind, opts }),
    go: () => {},
  });
  await ctl.load();

  // Mention arrival -> rings with "mention"
  fake.set(list([item({ id: 1, key: "Ticket:1" }), item({ id: 2, key: "Ticket:2", event: "mentioned" })]));
  ctl.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await tick();
  assert.equal(ringCalls.at(-1)?.kind, "mention");

  // Urgent arrival (priority 5) -> rings with "urgent"
  const urgentList = list([
    item({ id: 1, key: "Ticket:1" }),
    item({ id: 2, key: "Ticket:2", event: "mentioned" }),
    item({ id: 3, key: "Ticket:3", event: "commented" }),
  ]);
  urgentList.objects["Ticket:3"].priority = 5;
  fake.set(urgentList);
  ctl.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await tick();
  assert.equal(ringCalls.at(-1)?.kind, "urgent");

  // Preferences: volume slider live readout, test sound passes { force: true, volume }, saved to localStorage
  (document.querySelector(".glpi-rt-bell-head button[aria-label='" + en.prefs + "']") as HTMLElement).click();
  await tick();
  const slider = document.querySelector<HTMLInputElement>(".glpi-rt-prefs input[data-sound-volume='1']")!;
  const readout = document.querySelector<HTMLElement>(".glpi-rt-sound-volume-value")!;
  const distinctCb = document.querySelector<HTMLInputElement>(".glpi-rt-prefs input[data-sound-distinct='1']")!;
  assert.equal(slider.value, "50");
  assert.equal(readout.textContent, "50%");
  assert.equal(distinctCb.checked, true);

  slider.value = "80";
  slider.dispatchEvent(event("input", {}, { bubbles: true }));
  assert.equal(readout.textContent, "80%");

  (document.querySelector(".glpi-rt-sound-test") as HTMLElement).click();
  assert.deepEqual(ringCalls.at(-1), { kind: "default", opts: { force: true, volume: 80 } });

  distinctCb.checked = false;
  document.querySelector<HTMLFormElement>(".glpi-rt-prefs")!.dispatchEvent(event("submit", {}, { cancelable: true }));
  await tick();
  await tick();
  assert.equal(soundVolume(win), 80);
  assert.equal(soundDistinct(win), false);
});

test("keyboard shortcuts: Alt+N toggles bell, j/k/arrows navigate, Enter opens, m marks read/unread", async () => {
  const l = list([
    item({ id: 1, key: "Ticket:10", is_read: false }),
    item({ id: 2, key: "Ticket:20", is_read: false }),
    item({ id: 3, key: "Ticket:30", is_read: true }),
  ]);
  const { ctl, fake, gone, document, $ } = bell(l);
  const proto = (document.defaultView as any).HTMLElement.prototype;
  const origFocus = proto.focus;
  proto.focus = function (this: HTMLElement) {
    (document as any).focused = this;
  };
  try {
    ctl.withRead = true;
    await ctl.load();

    const btn = $<HTMLButtonElement>(".glpi-rt-bell-button")!;
    const panel = $(".glpi-rt-bell-panel")!;
    assert.equal(btn.getAttribute("aria-keyshortcuts"), "Alt+N");
    assert.ok(btn.getAttribute("title")?.includes("Alt+N"));
    assert.equal(panel.hidden, true);

    // Alt+N opens the panel.
    document.dispatchEvent(event("keydown", { key: "n", altKey: true }, { bubbles: true, cancelable: true }));
    assert.equal(panel.hidden, false, "Alt+N opens panel");

    // Alt+N while typing inside an input is ignored.
    const searchToggle = $<HTMLButtonElement>(".glpi-rt-search-toggle")!;
    searchToggle.click();
    const searchInput = $<HTMLInputElement>(".glpi-rt-bell-search input[type='search']")!;
    searchInput.focus();
    searchInput.dispatchEvent(event("keydown", { key: "n", altKey: true }, { bubbles: true, cancelable: true }));
    assert.equal(panel.hidden, false, "Alt+N ignored inside input");

    // Typing j/k/m inside search input is not hijacked.
    searchInput.dispatchEvent(event("keydown", { key: "j" }, { bubbles: true, cancelable: true }));
    assert.equal(document.activeElement === searchInput, true);

    // ArrowDown from search input jumps to the first notification row.
    searchInput.dispatchEvent(event("keydown", { key: "ArrowDown" }, { bubbles: true, cancelable: true }));
    assert.equal((document.activeElement as HTMLElement)?.getAttribute("data-key"), "Ticket:10");

    // j / ArrowDown moves down, k / ArrowUp moves up.
    document.dispatchEvent(event("keydown", { key: "j" }, { bubbles: true, cancelable: true }));
    assert.equal((document.activeElement as HTMLElement)?.getAttribute("data-key"), "Ticket:20");
    document.dispatchEvent(event("keydown", { key: "ArrowDown" }, { bubbles: true, cancelable: true }));
    assert.equal((document.activeElement as HTMLElement)?.getAttribute("data-key"), "Ticket:30");
    document.dispatchEvent(event("keydown", { key: "k" }, { bubbles: true, cancelable: true }));
    assert.equal((document.activeElement as HTMLElement)?.getAttribute("data-key"), "Ticket:20");
    document.dispatchEvent(event("keydown", { key: "ArrowUp" }, { bubbles: true, cancelable: true }));
    assert.equal((document.activeElement as HTMLElement)?.getAttribute("data-key"), "Ticket:10");

    // m marks the focused unread row as read and keeps focus in the list.
    fake.set(list([
      item({ id: 1, key: "Ticket:10", is_read: true }),
      item({ id: 2, key: "Ticket:20", is_read: false }),
      item({ id: 3, key: "Ticket:30", is_read: true }),
    ]));
    document.dispatchEvent(event("keydown", { key: "m" }, { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "read_item", item: "Ticket:10" } });
    assert.equal((document.activeElement as HTMLElement)?.getAttribute("data-key"), "Ticket:10", "focus restored after m");

    // Pressing m again on now-read row marks it unread.
    document.dispatchEvent(event("keydown", { key: "m" }, { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    assert.deepEqual(fake.calls.at(-1), { method: "act", body: { action: "unread", id: 1 } });

    // Enter on focused row opens the item link.
    document.dispatchEvent(event("keydown", { key: "Enter" }, { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    assert.equal(gone.at(-1), "/front/ticket.form.php?id=10");

    // Alt+N closes the panel and returns focus to the bell button.
    document.dispatchEvent(event("keydown", { key: "n", altKey: true }, { bubbles: true, cancelable: true }));
    assert.equal(panel.hidden, true, "Alt+N closes panel");
    assert.equal(document.activeElement === btn, true);
  } finally {
    proto.focus = origFocus;
  }
});

test("foreground room suppression skips sound for the currently open ticket only", async () => {
  const { document } = page(`<!doctype html><html lang="en"><body><div data-glpi-realtime-room="Ticket:4"></div></body></html>`);
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  const existing = item({ id: 1, key: "Ticket:1", ts: 1000 });
  const fake = fakeApi(list([existing]));
  const ctl = new InboxController(fake.api);
  const ringCalls: Array<SoundKind | undefined> = [];
  new Bell({
    doc: document,
    ctl,
    api: fake.api,
    t: en,
    rootDoc: "",
    ring: (kind) => ringCalls.push(kind),
    go: () => {},
  });
  await ctl.load();

  // Arrival on Ticket:4 (open in this visible tab) -> badge updates, no sound.
  const openTicket = item({ id: 2, key: "Ticket:4", event: "commented", ts: 2000 });
  fake.set(list([existing, openTicket]));
  ctl.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await tick();
  assert.equal(ringCalls.length, 0, "no sound for the ticket open in the foreground tab");
  assert.equal(document.querySelector(".glpi-rt-bell-badge")!.textContent, "2", "badge still updated");

  // Arrival on Ticket:5 (not open here) -> rings normally.
  fake.set(list([
    existing,
    openTicket,
    item({ id: 3, key: "Ticket:5", event: "mentioned", ts: 3000 }),
  ]));
  ctl.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await tick();
  assert.deepEqual(ringCalls, ["mention"], "sound still plays for other tickets");
});

test("tab title stays clean while visible (URL copy) and shows count only on hidden leader tab", async () => {
  const { document, window: win } = page(`<!doctype html><html lang="en"><head><title>GLPI - Ticket #42</title></head><body></body></html>`);
  let vis: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis });

  const peers = new Set<{ listeners: Set<(e: { data: unknown }) => void>; closed: boolean }>();
  const hub = () => {
    const peer = { listeners: new Set<(e: { data: unknown }) => void>(), closed: false };
    peers.add(peer);
    return {
      postMessage(msg: unknown) {
        if (peer.closed) return;
        const copy = structuredClone(msg);
        for (const other of peers) if (other !== peer && !other.closed) for (const fn of other.listeners) fn({ data: copy });
      },
      addEventListener(_t: "message", fn: (e: { data: unknown }) => void) { peer.listeners.add(fn); },
      removeEventListener(_t: "message", fn: (e: { data: unknown }) => void) { peer.listeners.delete(fn); },
      close() { peer.closed = true; peers.delete(peer); },
    };
  };
  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
  Object.defineProperty(win, "localStorage", { configurable: true, value: storage });

  let now = 1_000;
  const tabs1 = new TabCoordinator({ win, doc: document, now: () => now, createChannel: hub, heartbeatMs: 0 });
  const fake = fakeApi(list([item({ id: 1, key: "Ticket:1" }), item({ id: 2, key: "Ticket:2" })]));
  const ctl1 = new InboxController(fake.api, false, { tabs: tabs1 });
  let rings1 = 0;
  new Bell({ doc: document, ctl: ctl1, api: fake.api, t: en, rootDoc: "", tabs: tabs1, ring: () => rings1++, go: () => {} });
  await ctl1.load();

  // Tab is visible -> title must stay clean so copying URL from address bar never copies "(2) ".
  assert.equal(document.title, "GLPI - Ticket #42");

  // User switches to another tab -> hidden leader tab displays "(2) "
  vis = "hidden";
  document.dispatchEvent(event("visibilitychange"));
  assert.equal(document.title, "(2) GLPI - Ticket #42");

  // Second tab opens and takes leadership -> tab 1 strips "(2) " immediately
  now += 500;
  const { document: doc2, window: win2 } = page(`<!doctype html><html lang="en"><head><title>GLPI - Home</title></head><body></body></html>`);
  let vis2: DocumentVisibilityState = "hidden";
  Object.defineProperty(doc2, "visibilityState", { configurable: true, get: () => vis2 });
  Object.defineProperty(win2, "localStorage", { configurable: true, value: storage });
  const tabs2 = new TabCoordinator({ win: win2, doc: doc2, now: () => now, createChannel: hub, heartbeatMs: 0 });
  const ctl2 = new InboxController(fake.api, false, { tabs: tabs2 });
  let rings2 = 0;
  new Bell({ doc: doc2, ctl: ctl2, api: fake.api, t: en, rootDoc: "", tabs: tabs2, ring: () => rings2++, go: () => {} });
  await ctl2.load();

  assert.equal(document.title, "GLPI - Ticket #42", "follower tab stripped count");
  assert.equal(doc2.title, "(2) GLPI - Home", "new hidden leader shows count");

  // New notification arrives -> only leader (tab 2) rings
  fake.set(list([item({ id: 1, key: "Ticket:1" }), item({ id: 2, key: "Ticket:2" }), item({ id: 3, key: "Ticket:3", ts: 3000 })]));
  ctl2.refresh(true);
  await new Promise((r) => setTimeout(r, 300));
  await tick();
  assert.equal(rings2, 1, "leader rang once");
  assert.equal(rings1, 0, "follower stayed silent");

  // Leader closes -> tab 1 takes over and shows "(3) " (since it is hidden)
  tabs2.destroy();
  assert.equal(document.title, "(3) GLPI - Ticket #42");

  // Switching back to tab 1 (visible) -> strips "(3) " cleanly for URL copy
  vis = "visible";
  document.dispatchEvent(event("visibilitychange"));
  assert.equal(document.title, "GLPI - Ticket #42");
  tabs1.destroy();
});

test("eventIcon ignores Object.prototype keys and falls back to bell", () => {
  const { document } = page();
  const prevDoc = globalThis.document;
  globalThis.document = document;
  try {
    assert.equal(eventIcon("toString").className, "ti ti-bell");
    assert.equal(eventIcon("constructor").className, "ti ti-bell");
    assert.equal(eventIcon("mentioned").className, "ti ti-at");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("Pass 3: in-flight InboxController.load() discards stale response when sibling receive() updated list mid-flight", async () => {
  const unread5 = list([
    item({ id: 1, key: "Ticket:1", is_read: false }),
    item({ id: 2, key: "Ticket:2", is_read: false }),
  ]);
  const cleared = list([], { counts: { all: 0 } as InboxList["counts"] });
  let resolveSlow!: (v: InboxList | null) => void;
  const api = {
    list: () => new Promise<InboxList | null>((r) => { resolveSlow = r; }),
    act: async () => cleared,
    savePreferences: async () => ({ preferences: prefs }),
    assign: async () => ({ ok: true, message: "" }),
  } as unknown as InboxApi;
  const broadcasts: InboxList[] = [];
  const fakeTabs = {
    onInbox: () => () => {},
    isLeader: () => true,
    broadcastInbox: (l: InboxList) => broadcasts.push(l),
  } as unknown as TabCoordinator;

  const ctl = new InboxController(api, false, { tabs: fakeTabs });
  const observed: Array<{ count: number; ring: boolean }> = [];
  ctl.onChange((l, ring) => observed.push({ count: l.counts.all ?? 0, ring }));
  ctl.seed(unread5);
  observed.length = 0;

  // Tab 1 starts an HTTP load(); while in flight, Tab 2 marks all read and broadcasts via receive().
  const loading = ctl.load();
  ctl.receive(cleared);
  assert.equal(ctl.list?.counts.all, 0, "receive() applied cleared list");

  // Tab 1's older HTTP GET now resolves with stale unread items -> MUST be discarded!
  resolveSlow(unread5);
  await loading;
  assert.equal(ctl.list?.counts.all, 0, "stale in-flight load() must not revert list back to unread");
  assert.equal(broadcasts.length, 0, "stale in-flight load() must not re-broadcast stale list to sibling tabs");
  assert.deepEqual(observed, [{ count: 0, ring: false }]);
});

test("Pass 3: pressing Escape while Preferences modal is open closes the modal without closing the Bell panel", async () => {
  const { ctl, document, $ } = bell(list([item({ id: 1, key: "Ticket:1" })]));
  await ctl.load();
  const panel = $<HTMLElement>(".glpi-rt-bell-panel")!;
  $<HTMLButtonElement>(".glpi-rt-bell-button")!.click();
  assert.equal(panel.hidden, false, "bell panel is open");

  $<HTMLButtonElement>(`.glpi-rt-bell-head button[aria-label='${en.prefs}']`)!.click();
  await tick();
  assert.ok(document.querySelector(".glpi-rt-overlay"), "preferences modal opened");

  document.dispatchEvent(event("keydown", { key: "Escape" }, { bubbles: true, cancelable: true }));
  assert.equal(document.querySelector(".glpi-rt-overlay") === null, true, "Escape closes preferences modal");
  assert.equal(panel.hidden, false, "Escape on modal must NOT close the Bell panel behind it");
});
