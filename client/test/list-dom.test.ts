import assert from "node:assert/strict";
import { test } from "node:test";

import { ListPresence, SCROLL_MAX_AGE_MS, SCROLL_STORAGE_KEY } from "../src/list.ts";
import { page } from "./dom.ts";

// A GLPI list page without a browser: rows that changed since it was displayed are marked,
// and a banner offers to refresh it.

function table(ids: number[]): string {
  const rows = ids
    .map((id) => `<tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][${id}]"></td><td data-searchopt-content-id="1"><a href="/front/ticket.form.php?id=${id}">T${id}</a></td></tr>`)
    .join("");
  return `<!doctype html><html><head></head><body><div class="table-responsive"><table class="search-results"><tbody>${rows}</tbody></table></div></body></html>`;
}

function setup(ids: number[], lang = "en") {
  const { document } = page(table(ids));
  const handlers = new Map<string, (m: any) => void>();
  const watched: string[][] = [];
  const client = {
    user: { id: 1 },
    watch: (rooms: string[]) => watched.push(rooms),
    on: (type: string, h: (m: any) => void) => (handlers.set(type, h), () => {}),
  };
  let reloads = 0;
  const list = new ListPresence(document, client, async (items) => items, lang, () => reloads++);
  const emit = (type: string, m: any) => handlers.get(type)?.(m);
  const rowOf = (id: number) => document.querySelector(`input[name='item[Ticket][${id}]']`)!.closest("tr")!;
  const bannerText = () => document.querySelector(".glpi-rt-list-changed-text")?.textContent ?? null;
  return { document, list, emit, watched, rowOf, bannerText, reloads: () => reloads };
}

/** scan() waits 300 ms (GLPI redraws in bursts), then asks for grants. */
async function scanned(list: ListPresence) {
  list.scan();
  await new Promise((r) => setTimeout(r, 350));
}

test("a changed row is marked; a banner counts them and refreshes the list", async () => {
  const { document, list, emit, watched, rowOf, bannerText, reloads } = setup([1, 2, 3]);
  await scanned(list);
  assert.deepEqual(watched.at(-1), ["Ticket:1", "Ticket:2", "Ticket:3"]);
  assert.equal(bannerText(), null, "no banner before a change");

  emit("changed", { room: "Ticket:2" });
  assert.equal(rowOf(2).classList.contains("glpi-rt-row-changed"), true);
  assert.equal(rowOf(2).getAttribute("title"), "Changed since the list was displayed");
  assert.equal(rowOf(1).classList.contains("glpi-rt-row-changed"), false);
  assert.equal(bannerText(), "Items changed in this list: 1");

  emit("changed", { room: "Ticket:3" });
  emit("changed", { room: "Ticket:3" });
  assert.equal(bannerText(), "Items changed in this list: 2", "each row counts once");
  assert.equal(document.querySelectorAll(".glpi-rt-list-changed").length, 1, "one banner");
  assert.equal(document.querySelector(".glpi-rt-list-changed")!.nextElementSibling?.classList.contains("table-responsive"), true, "above the list");

  (document.querySelector(".glpi-rt-list-changed button") as HTMLElement).click();
  assert.equal(reloads(), 1);
});

test("rows not on the page are ignored", async () => {
  const { list, emit, bannerText } = setup([1]);
  await scanned(list);
  emit("changed", { room: "Ticket:9" });
  assert.equal(bannerText(), null);
});

test("another page of the list starts afresh", async () => {
  const { document, list, emit, rowOf, bannerText } = setup([1, 2]);
  await scanned(list);
  emit("changed", { room: "Ticket:1" });
  assert.equal(bannerText(), "Items changed in this list: 1");
  // GLPI shows the next page (rows 2 and 3).
  rowOf(1).remove();
  document.querySelector("tbody")!.insertAdjacentHTML("beforeend", `<tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][3]"></td><td data-searchopt-content-id="1">T3</td></tr>`);
  await scanned(list);
  assert.equal(bannerText(), null, "banner gone");
  assert.equal(document.querySelectorAll(".glpi-rt-row-changed").length, 0);
});

test("the same rows redrawn by GLPI keep their mark", async () => {
  const { document, list, emit, bannerText } = setup([1, 2]);
  await scanned(list);
  emit("changed", { room: "Ticket:1" });
  // GLPI redraws the same rows (an AJAX refresh of the same page).
  const tbody = document.querySelector("tbody")!;
  tbody.innerHTML = tbody.innerHTML.replace(/ class="glpi-rt-row-changed"| title="[^"]*"/g, "");
  await scanned(list);
  const row = document.querySelector("input[name='item[Ticket][1]']")!.closest("tr")!;
  assert.equal(row.classList.contains("glpi-rt-row-changed"), true);
  assert.equal(bannerText(), "Items changed in this list: 1");
});

test("in French", async () => {
  const { list, emit, bannerText } = setup([1, 2], "fr-FR");
  await scanned(list);
  emit("changed", { room: "Ticket:1" });
  assert.equal(bannerText(), "Éléments modifiés dans cette liste : 1");
  emit("changed", { room: "Ticket:2" });
  assert.equal(bannerText(), "Éléments modifiés dans cette liste : 2");
});

test("resync: the list may be out of date, until it is displayed again", async () => {
  const { document, list, emit, rowOf, bannerText, reloads } = setup([1, 2]);
  emit("resync", {});
  assert.equal(bannerText(), null, "nothing followed yet");
  await scanned(list);
  emit("resync", {});
  assert.equal(bannerText(), "Live updates were interrupted: this list may have changed.");
  emit("changed", { room: "Ticket:1" });
  assert.equal(bannerText(), "Items changed in this list: 1", "known changes say more");
  (document.querySelector(".glpi-rt-list-changed button") as HTMLElement).click();
  assert.equal(reloads(), 1);
  // GLPI shows another page: afresh.
  rowOf(1).remove();
  await scanned(list);
  assert.equal(bannerText(), null);
});

test("who is on each row: GLPI's pictures or initials, inactive ones dimmed, +N beyond three, updated in place", async () => {
  const { emit, list, rowOf, document } = setup([1, 2]);
  await scanned(list);
  const u = (id: number, active = true, picture = "") => ({ id, name: `User ${id}`, since: id, active, avatar: picture ? { picture } : undefined });
  emit("presence", { room: "Ticket:1", users: [{ id: 1, name: "Me", since: 0, active: true }, u(2, true, "/front/document.send.php?file=_pictures/2.jpg"), u(3, false), u(4), u(5), u(6)] });
  const box = rowOf(1).querySelector(".glpi-rt-row-presence")!;
  const minis = Array.from(box.querySelectorAll(".glpi-rt-mini"));
  assert.equal(minis.length, 4, "three avatars, then +2");
  assert.equal(minis[0].getAttribute("style")?.includes("_pictures/2.jpg"), true, "GLPI's picture");
  assert.equal(minis[1].classList.contains("is-inactive"), true);
  assert.equal(minis[3].textContent, "+2");
  assert.equal(minis[3].getAttribute("title"), "User 5, User 6");
  assert.match(box.getAttribute("aria-label") ?? "", /^Also on this ticket: User 2, User 3, User 4, User 5, User 6$/);
  const before = rowOf(1).querySelector(".glpi-rt-row-presence");
  emit("presence", { room: "Ticket:1", users: [{ id: 1, name: "Me", since: 0, active: true }, u(2, true, "/front/document.send.php?file=_pictures/2.jpg"), u(3, false), u(4), u(5), u(6)] });
  assert.equal(rowOf(1).querySelector(".glpi-rt-row-presence") === before, true, "unchanged: left alone");
  emit("presence", { room: "Ticket:1", users: [{ id: 1, name: "Me", since: 0, active: true }] });
  assert.equal(rowOf(1).querySelector(".glpi-rt-row-presence") === null, true, "only ourselves: none");
  void document;
});

test("rows without a title column: the avatars go next to the item's link, else in the second cell", async () => {
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><table class="search-results"><tbody>
    <tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][7]"></td><td class="x"><a href="/front/ticket.form.php?id=7">T7</a></td></tr>
    <tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Computer][8]"></td><td class="second">C8</td></tr>
  </tbody></table></body></html>`);
  const handlers = new Map<string, (m: any) => void>();
  const list = new ListPresence(document, { user: { id: 1 }, watch: () => {}, on: (t: string, h: (m: any) => void) => (handlers.set(t, h), () => {}) }, async (i) => i, "en", () => {});
  await scanned(list);
  const users = [{ id: 2, name: "Bob", since: 1, active: true }];
  handlers.get("presence")!({ room: "Ticket:7", users });
  handlers.get("presence")!({ room: "Computer:8", users });
  assert.equal(document.querySelector("td.x .glpi-rt-row-presence") !== null, true, "the link's cell");
  assert.equal(document.querySelector("td.second .glpi-rt-row-presence") !== null, true, "the second cell");
});

test("composing users on a list row get a pencil mini-badge and activity tooltip, updated on change", async () => {
  const { emit, list, rowOf } = setup([1], "en");
  await scanned(list);
  emit("presence", { room: "Ticket:1", users: [{ id: 2, name: "Bob", since: 1, active: true, composing: "task" }] });
  let mini = rowOf(1).querySelector<HTMLElement>(".glpi-rt-row-presence .glpi-rt-mini")!;
  assert.equal(mini.classList.contains("is-composing"), true);
  assert.ok(mini.querySelector(".glpi-rt-avatar-badge .ti-pencil"), "pencil mini-badge shown");
  assert.equal(mini.getAttribute("title"), "Bob — writing a task…");
  assert.equal(mini.textContent, "BO", "badge has no text content");

  // Stops composing -> signature changes, badge removed.
  emit("presence", { room: "Ticket:1", users: [{ id: 2, name: "Bob", since: 1, active: true }] });
  mini = rowOf(1).querySelector<HTMLElement>(".glpi-rt-row-presence .glpi-rt-mini")!;
  assert.equal(mini.classList.contains("is-composing"), false);
  assert.equal(mini.querySelector(".glpi-rt-avatar-badge"), null);
  assert.match(mini.getAttribute("title") ?? "", /^Bob — active on this ticket$/);
});

function fakeSessionStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  };
}

test("refresh button saves scroll position and restores it once on matching path and fresh timestamp", async () => {
  const storage = fakeSessionStorage();
  const { document, list, emit, reloads } = setup([1, 2]);
  const win = document.defaultView as any;
  win.sessionStorage = storage;
  win.location = { pathname: "/front/ticket.php", search: "?start=50" };
  win.scrollY = 420;

  await scanned(list);
  emit("changed", { room: "Ticket:1" });
  (document.querySelector(".glpi-rt-list-changed button") as HTMLElement).click();
  assert.equal(reloads(), 1);

  const saved = JSON.parse(storage.getItem(SCROLL_STORAGE_KEY) ?? "null");
  assert.equal(saved.path, "/front/ticket.php?start=50");
  assert.equal(saved.y, 420);
  assert.equal(typeof saved.at, "number");

  // Reloaded list on the same path restores scroll once and clears the key.
  const next = setup([1, 2]);
  const nextWin = next.document.defaultView as any;
  const scrolls: [number, number][] = [];
  nextWin.sessionStorage = storage;
  nextWin.location = { pathname: "/front/ticket.php", search: "?start=50" };
  nextWin.scrollTo = (x: number, y: number) => scrolls.push([x, y]);

  await scanned(next.list);
  assert.deepEqual(scrolls, [[0, 420]]);
  assert.equal(storage.getItem(SCROLL_STORAGE_KEY), null, "key removed immediately");

  // Subsequent scans on the same instance do not scroll again even if storage is re-populated.
  storage.setItem(SCROLL_STORAGE_KEY, JSON.stringify({ path: "/front/ticket.php?start=50", y: 999, at: Date.now() }));
  await scanned(next.list);
  assert.deepEqual(scrolls, [[0, 420]], "restored at most once per instance");
});

test("saved scroll position is ignored when stale or on a different path", async () => {
  const storage = fakeSessionStorage();

  // Stale entry (> SCROLL_MAX_AGE_MS).
  storage.setItem(
    SCROLL_STORAGE_KEY,
    JSON.stringify({ path: "/front/ticket.php?start=0", y: 300, at: Date.now() - SCROLL_MAX_AGE_MS - 1000 }),
  );
  const stale = setup([1]);
  const staleWin = stale.document.defaultView as any;
  const staleScrolls: [number, number][] = [];
  staleWin.sessionStorage = storage;
  staleWin.location = { pathname: "/front/ticket.php", search: "?start=0" };
  staleWin.scrollTo = (x: number, y: number) => staleScrolls.push([x, y]);
  await scanned(stale.list);
  assert.deepEqual(staleScrolls, []);
  assert.equal(storage.getItem(SCROLL_STORAGE_KEY), null, "stale entry cleaned up");

  // Different path.
  storage.setItem(
    SCROLL_STORAGE_KEY,
    JSON.stringify({ path: "/front/change.php?start=0", y: 300, at: Date.now() }),
  );
  const other = setup([1]);
  const otherWin = other.document.defaultView as any;
  const otherScrolls: [number, number][] = [];
  otherWin.sessionStorage = storage;
  otherWin.location = { pathname: "/front/ticket.php", search: "?start=0" };
  otherWin.scrollTo = (x: number, y: number) => otherScrolls.push([x, y]);
  await scanned(other.list);
  assert.deepEqual(otherScrolls, []);
});

test("stale grant() response after page navigation does not overwrite watch() for newer rows", async () => {
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><table class="search-results"><tbody>
    <tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][1]"></td><td data-searchopt-content-id="1"><a href="/front/ticket.form.php?id=1">T1</a></td></tr>
  </tbody></table></body></html>`);
  const watched: string[][] = [];
  let resolveFirst!: (rooms: string[]) => void;
  let grantCalls = 0;
  const list = new ListPresence(
    document,
    { user: { id: 1 }, watch: (r) => watched.push(r), on: () => () => {} },
    async (items) => {
      grantCalls++;
      if (grantCalls === 1) {
        return await new Promise<string[]>((r) => {
          resolveFirst = r;
        });
      }
      return items;
    },
    "en",
    () => {},
  );

  // Trigger first follow (Ticket:1), which stalls in grant().
  const firstDone = (list as unknown as { follow(): Promise<void> }).follow();
  // User paginates to Ticket:2 before Ticket:1's grant resolves.
  document.querySelector("tbody")!.innerHTML = `<tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][2]"></td><td data-searchopt-content-id="1"><a href="/front/ticket.form.php?id=2">T2</a></td></tr>`;
  await (list as unknown as { follow(): Promise<void> }).follow();
  assert.deepEqual(watched, [["Ticket:2"]], "second page watched");

  // Now first page's stale grant resolves -> MUST be ignored!
  resolveFirst(["Ticket:1"]);
  await firstDone;
  assert.deepEqual(watched, [["Ticket:2"]], "stale grant did not overwrite watch() with Ticket:1");
});

test("Pass 3: transient grant failure does not latch keys or wipe watches, reconnect/watching shortage re-grants, and pagination prunes users map", async () => {
  const { document } = page(table([1, 2]));
  const handlers = new Map<string, ((m: any) => void)[]>();
  const watched: string[][] = [];
  let grantMode: "fail" | "ok" = "fail";
  let grantCalls = 0;
  const client = {
    user: { id: 1 },
    watch: (r: string[]) => watched.push(r),
    on: (type: string, h: (m: any) => void) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  const emit = (type: string, m: any) => (handlers.get(type) ?? []).forEach((h) => h(m));
  const list = new ListPresence(
    document,
    client,
    async (items) => {
      grantCalls++;
      return grantMode === "fail" ? null : items;
    },
    "en",
    () => {},
    0,
  );

  // 1. Transient failure (null) must NOT latch keys or call watch([]).
  await (list as unknown as { follow(): Promise<void> }).follow();
  assert.equal(grantCalls, 1);
  assert.deepEqual(watched, [], "transient failure must not call watch([])");

  // Next scan on the same rows recovers!
  grantMode = "ok";
  await (list as unknown as { follow(): Promise<void> }).follow();
  assert.equal(grantCalls, 2);
  assert.deepEqual(watched, [["Ticket:1", "Ticket:2"]]);

  // 2. First hello (initial connect) does not redundantly re-grant; second hello (reconnect) DOES re-grant.
  emit("hello", { conn: "c1", user: { id: 1, name: "Me" }, ping_interval: 30 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(grantCalls, 2, "initial hello does not double-grant");
  emit("hello", { conn: "c2", user: { id: 1, name: "Me" }, ping_interval: 30 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(grantCalls, 3, "reconnect hello re-grants watched rows");

  // 3. Server reports empty `watching` after Valkey evicted grants -> re-grants once.
  emit("watching", { rooms: [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(grantCalls, 4, "unexpected watching shortage triggers re-grant");

  // 4. Users map prunes removed rows when navigating to a new page.
  emit("presence", { room: "Ticket:1", users: [{ id: 2, name: "Bob", since: 1, active: true }] });
  emit("presence", { room: "Ticket:999", users: [{ id: 3, name: "Eve", since: 1, active: true }] });
  document.querySelector("tbody")!.innerHTML = `<tr><td><input type="checkbox" class="massive_action_checkbox" name="item[Ticket][3]"></td><td data-searchopt-content-id="1"><a href="/front/ticket.form.php?id=3">T3</a></td></tr>`;
  await (list as unknown as { follow(): Promise<void> }).follow();
  const usersMap = (list as unknown as { users: Map<string, unknown> }).users;
  assert.equal(usersMap.has("Ticket:1"), false, "pruned old row Ticket:1 from users map");
  assert.equal(usersMap.has("Ticket:999"), false, "ignored/pruned unfollowed Ticket:999 from users map");
});

test("Pass 3 review: scan() on unchanged rows preserves pending regrantTimer, and resync/late-mount hello recover after initial transient grant failure", async () => {
  const { document } = page(table([1, 2]));
  const handlers = new Map<string, ((m: any) => void)[]>();
  const watched: string[][] = [];
  let failOnce = true;
  let grantCalls = 0;
  const client = {
    user: { id: 1 },
    state: "open",
    watch: (r: string[]) => watched.push(r),
    on: (type: string, h: (m: any) => void) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  const emit = (type: string, m: any) => (handlers.get(type) ?? []).forEach((h) => h(m));
  // 1. Late-mounted ListPresence (client.state === "open"): initial grant fails transiently.
  const list = new ListPresence(
    document,
    client,
    async (items) => {
      grantCalls++;
      if (failOnce) {
        failOnce = false;
        return null;
      }
      return items;
    },
    "en",
    () => {},
    40,
  );
  await (list as unknown as { follow(): Promise<void> }).follow();
  assert.equal(grantCalls, 1);
  assert.deepEqual(watched, []);

  // resync after initial transient failure MUST trigger regrantSoon() and recover!
  emit("resync", {});
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(grantCalls, 2, "resync recovers from initial transient grant failure");
  assert.deepEqual(watched, [["Ticket:1", "Ticket:2"]]);

  // 2. First reconnect hello on late-mounted list (client.state was "open") schedules regrantTimer;
  // an unrelated scan()/follow(false) on unchanged rows must NOT cancel that pending regrantTimer.
  emit("hello", { conn: "c2", user: { id: 1, name: "Me" }, ping_interval: 30 });
  list.scan();
  await (list as unknown as { follow(): Promise<void> }).follow();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(grantCalls, 3, "late-mounted reconnect hello re-grants even when scan/follow(false) runs on unchanged rows");
});
