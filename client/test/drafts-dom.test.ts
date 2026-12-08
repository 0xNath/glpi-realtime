import assert from "node:assert/strict";
import { test } from "node:test";

import { type DraftClient, isValidDraftId, saveLocalDraft, SharedDrafts } from "../src/drafts.ts";
import { event, page, tick } from "./dom.ts";

// Shared drafts v2 in a DOM without a browser: multi-drafts, writing, handoff/request,
// meta capture/restore, following a colleague's draft, taking over one left by a closed tab,
// resuming own draft after F5, and localStorage fallback.

const ROOM = "Ticket:1";
const ME = { id: 1, name: "Me", conn: "c-me" };
const BOB = { id: 2, name: "Bob", conn: "c-bob" };
const ALICE = { id: 3, name: "Alice", conn: "c-alice" };

/** In-memory Storage mock for localStorage fallback tests. */
function fakeStorage(): Storage {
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

/** A fake real-time client: what was sent, and a way to deliver server messages. */
function fakeClient() {
  const sent: any[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: DraftClient = {
    conn: ME.conn,
    user: { id: ME.id },
    send: (msg) => (sent.push(msg), sent.length),
    on: (type, h) => {
      handlers.set(type, [...(handlers.get(type) ?? []), h]);
      return () => {};
    },
  };
  const emit = (type: string, msg: any) => (handlers.get(type) ?? []).forEach((h) => h(msg));
  return { client, sent, emit, last: (t: string) => sent.filter((m) => m.t === t).at(-1) };
}

/** GLPI's answer block with its TinyMCE (a fake, through `globalThis.tinymce`). */
function answerBlock(document: Document, cls = "ITILFollowup", extraFields = "") {
  const block = document.createElement("div");
  block.id = `new-${cls}-block`;
  block.innerHTML = `<div class="card-body"><form>
    <input type="hidden" name="_glpi_csrf_token" value="secret">
    <textarea name="content" id="content_${cls}"></textarea>
    <input type="checkbox" name="is_private">
    ${extraFields}
  </form></div>`;
  document.body.append(block);
  let content = "";
  const listeners: (() => void)[] = [];
  const editor = {
    initialized: true,
    getContent: () => content,
    setContent: (html: string) => {
      content = html;
      listeners.forEach((l) => l());
    },
    on: (_events: string, fn: () => void) => listeners.push(fn),
    type: (html: string) => ((content = html), listeners.forEach((l) => l())),
  };
  const editors = ((globalThis as any).tinymce ??= { editors: {} as Record<string, unknown>, get: (id: string) => (globalThis as any).tinymce.editors[id] ?? null });
  editors.editors[`content_${cls}`] = editor;
  return { block, editor };
}

function setup(lang = "en", now = () => Date.now()) {
  const { document } = page();
  delete (globalThis as any).tinymce;
  delete (globalThis as any).bootstrap;
  delete (globalThis as any).jQuery;
  const fake = fakeClient();
  const storage = fakeStorage();
  const drafts = new SharedDrafts(document, fake.client, ROOM, lang, { storage, now });
  let changes = 0;
  drafts.onChange = () => changes++;
  return { document, drafts, storage, ...fake, changes: () => changes };
}

const debounce = () => new Promise((r) => setTimeout(r, 750)); // the 700 ms of share()

test("writing: the draft is shared once typing pauses, with draft_id, privacy and meta; sending it ends it", async () => {
  const { document, sent, last, storage } = setup();
  const { block, editor } = answerBlock(
    document,
    "ITILFollowup",
    `<select name="requesttypes_id"><option value="0">---</option><option value="3" selected>Phone</option></select>`,
  );
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>Hello <script>x()</script></p>");
  block.querySelector<HTMLInputElement>("input[name='is_private']")!.checked = true;
  await debounce();
  const d = last("draft");
  assert.equal(d.room, ROOM);
  assert.equal(d.kind, "followup");
  assert.ok(isValidDraftId(d.draft_id), "valid generated draft_id");
  assert.equal(d.private, true);
  assert.deepEqual(d.meta, { is_private: "1", requesttypes_id: "3" });
  assert.ok(d.html.includes("Hello") && !d.html.includes("<script"), "cleaned before it leaves");
  assert.equal(sent.filter((m) => m.t === "draft").length, 1, "one send per pause");
  assert.ok(storage.getItem(`glpi-rt-draft:u${ME.id}:${ROOM}:followup`), "saved to localStorage fallback");

  block.querySelector("form")!.dispatchEvent(event("submit", {}, { bubbles: true }));
  assert.deepEqual(last("draft_end"), { t: "draft_end", room: ROOM, kind: "followup", draft_id: d.draft_id });
  assert.equal(storage.getItem(`glpi-rt-draft:u${ME.id}:${ROOM}:followup`), null, "cleared from localStorage on submit");
});

test("multi-drafts: writing our own followup while Bob writes his gets its own draft_id", async () => {
  const { document, emit, sent, last } = setup();
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-bob", writer: BOB, private: false, updated: 1, away: false, rev: 1 });
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>mine</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1);
  assert.notEqual(last("draft").draft_id, "d-bob");
});

test("refused as locked: a note names the writer, nothing more is sent", async () => {
  const { document, emit, sent } = setup();
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>v1</p>");
  await debounce();
  const id = sent.length;
  emit("error", { id, code: "locked" });
  assert.match(block.querySelector(".glpi-rt-draft-note")?.textContent ?? "", /already writes this shared draft/);
  editor.type("<p>v2</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1, "no more sends");
});

test("refused as forbidden (cannot see private answers): no note, nothing more is sent", async () => {
  const { document, emit, sent } = setup();
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>v1</p>");
  await debounce();
  const id = sent.length;
  emit("error", { id, code: "forbidden" });
  assert.equal(block.querySelector(".glpi-rt-draft-note"), null);
  editor.type("<p>v2</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1, "no more sends");
});

test("taken over while writing: a note says who, nothing more is sent", async () => {
  const { document, emit, sent, last } = setup();
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>v1</p>");
  await debounce();
  const draftId = last("draft").draft_id;
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: draftId, writer: BOB, private: false, updated: 2, away: false, rev: 2 });
  assert.match(block.querySelector(".glpi-rt-draft-note")?.textContent ?? "", /Bob took over this draft/);
  editor.type("<p>v2</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1, "no more sends");
});

test("a colleague's draft: join shows it live in a sandboxed frame, Request hand asks ownership, leave stops it", async () => {
  const { document, drafts, emit, last, changes } = setup();
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-bob", writer: BOB, private: false, updated: 1, away: false, rev: 1 });
  assert.equal(changes(), 1);
  const info = drafts.info("followup", "d-bob")!;
  const placeholder = document.createElement("div");
  placeholder.innerHTML = `<div class="card-body"></div>`;
  drafts.decorate(placeholder, info);
  const join = [...placeholder.querySelectorAll("button")].find((b) => b.textContent!.includes("Join"))!;
  const req = [...placeholder.querySelectorAll("button")].find((b) => b.textContent === "Request hand")!;
  assert.ok(join, "a Join button");
  assert.ok(req, "a Request hand button on active draft");
  assert.equal([...placeholder.querySelectorAll("button")].some((b) => b.textContent === "Take over"), false, "no takeover while Bob is there");

  req.click();
  assert.deepEqual(last("draft_request"), { t: "draft_request", room: ROOM, kind: "followup", draft_id: "d-bob" });

  join.click();
  assert.deepEqual(last("draft_watch"), { t: "draft_watch", room: ROOM, kind: "followup", draft_id: "d-bob", on: true });

  drafts.decorate(placeholder, info); // redrawn on onChange
  const frame = placeholder.querySelector("iframe")!;
  assert.equal(frame.getAttribute("sandbox"), "", "no script, no same-origin");
  emit("draft", { room: ROOM, kind: "followup", draft_id: "d-bob", draft: { html: "<p>Bob's text</p>", private: false, writer: BOB, updated: 2, rev: 2 } });
  assert.match((frame as HTMLIFrameElement).srcdoc, /Bob's text/);
  assert.match((frame as HTMLIFrameElement).srcdoc, /default-src 'none'/);

  [...placeholder.querySelectorAll("button")].find((b) => b.textContent === "Leave")!.click();
  assert.deepEqual(last("draft_watch"), { t: "draft_watch", room: ROOM, kind: "followup", draft_id: "d-bob", on: false });
});

test("active writer sees Hand off button and inline banner on incoming draft_request", async () => {
  const { document, emit, last } = setup();
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>Working on it</p>");
  await debounce();
  const draftId = last("draft").draft_id;

  const handOffBtn = [...block.querySelectorAll("button")].find((b) => b.textContent === "Hand off");
  assert.ok(handOffBtn, "Hand off button shown to active writer");

  // Alice requests hand -> inline banner appears; Dismiss removes it.
  emit("draft_request", { room: ROOM, kind: "followup", draft_id: draftId, by: ALICE });
  assert.match(block.querySelector(".glpi-rt-draft-request")?.textContent ?? "", /Alice requests to take over this draft/);
  [...block.querySelectorAll<HTMLButtonElement>(".glpi-rt-draft-request button")].find((b) => b.textContent === "Dismiss")!.click();
  assert.equal(block.querySelector(".glpi-rt-draft-request"), null, "dismissed");

  // Bob requests hand -> Accept sends draft_handoff with to_conn.
  emit("draft_request", { room: ROOM, kind: "followup", draft_id: draftId, by: BOB });
  [...block.querySelectorAll<HTMLButtonElement>(".glpi-rt-draft-request button")].find((b) => b.textContent === "Accept")!.click();
  assert.deepEqual(last("draft_handoff"), { t: "draft_handoff", room: ROOM, kind: "followup", draft_id: draftId, to_conn: BOB.conn });
  assert.match(block.querySelector(".glpi-rt-draft-note")?.textContent ?? "", /handed off this draft to Bob/);
});

test("voluntary Hand off button releases draft without to_conn", async () => {
  const { document, last } = setup();
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>Release me</p>");
  await debounce();
  const draftId = last("draft").draft_id;

  const handOffBtn = [...block.querySelectorAll("button")].find((b) => b.textContent === "Hand off")!;
  handOffBtn.click();
  assert.deepEqual(last("draft_handoff"), { t: "draft_handoff", room: ROOM, kind: "followup", draft_id: draftId });
  assert.match(block.querySelector(".glpi-rt-draft-note")?.textContent ?? "", /You handed off this draft/);
});

test("no buttons on our own active tab's draft", () => {
  const { document, drafts, emit } = setup();
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-mine", writer: ME, private: false, updated: 1, away: false, rev: 1 });
  const mine = document.createElement("div");
  drafts.decorate(mine, drafts.info("followup", "d-mine")!);
  assert.equal(mine.querySelector("button"), null);
});

test("a draft left by a closed tab: listed, taken over into our own form with meta restored, then ours", async () => {
  const { document, drafts, emit, last, sent } = setup();
  const { block, editor } = answerBlock(
    document,
    "ITILSolution",
    `<select name="solutiontypes_id"><option value="0">---</option><option value="5">Fix</option></select>`,
  );
  let selectChanged = 0;
  block.querySelector("select[name='solutiontypes_id']")!.addEventListener("change", () => selectChanged++);

  emit("draft_info", { room: ROOM, kind: "solution", draft_id: "d-sol-1", writer: BOB, private: true, updated: 1, away: true, rev: 1 });
  assert.deepEqual(drafts.leftBehind().map((d) => d.kind), ["solution"]);
  assert.equal(drafts.leftLabel("solution", drafts.info("solution", "d-sol-1")!), "solution draft left by Bob");

  // GLPI's Bootstrap: showing the closed answer form fires shown.bs.collapse.
  (globalThis as any).bootstrap = {
    Collapse: { getOrCreateInstance: (el: Element) => ({ show: () => el.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true })) }) },
  };
  const placeholder = document.createElement("div");
  drafts.decorate(placeholder, drafts.info("solution", "d-sol-1")!);
  [...placeholder.querySelectorAll("button")].find((b) => b.textContent === "Take over")!.click();
  assert.deepEqual(last("draft_take"), { t: "draft_take", room: ROOM, kind: "solution", draft_id: "d-sol-1" });

  // The server makes us the writer and sends the text + meta.
  emit("draft", {
    room: ROOM,
    kind: "solution",
    draft_id: "d-sol-1",
    draft: { html: "<p>Bob's solution</p>", private: true, meta: { solutiontypes_id: "5" }, writer: ME, updated: 2, rev: 2 },
  });
  await tick();
  await tick();
  assert.equal(editor.getContent(), "<p>Bob's solution</p>");
  assert.equal(block.querySelector<HTMLInputElement>("input[name='is_private']")!.checked, true, "its privacy too");
  assert.equal(block.querySelector<HTMLSelectElement>("select[name='solutiontypes_id']")!.value, "5", "meta select restored");
  assert.equal(selectChanged, 1, "change event fired on select");
  const locks = sent.filter((m) => m.t === "lock");
  assert.deepEqual(locks, [
    { t: "lock", room: ROOM, scope: "solution", force: true },
    { t: "lock", room: ROOM, force: true, reason: "solution" },
  ], "a solution brings its locks along");

  // Ours now with the SAME draft_id: edits are shared, a reconnection shares it again.
  editor.type("<p>Bob's solution, finished</p>");
  await debounce();
  assert.match(last("draft").html, /finished/);
  assert.equal(last("draft").draft_id, "d-sol-1");
  const before = sent.length;
  emit("subscribed", { room: ROOM });
  await tick();
  assert.equal(sent.length, before + 1);
  assert.equal(last("draft").kind, "solution");
  assert.equal(last("draft").draft_id, "d-sol-1");
});

test("own draft from before F5 / another tab shows Resume your draft and Discard", () => {
  const { document, drafts, emit, last, storage } = setup();
  storage.setItem(`glpi-rt-draft:u${ME.id}:${ROOM}:followup`, JSON.stringify({ html: "<p>local</p>", private: false, meta: {}, savedAt: Date.now() }));
  emit("draft_info", {
    room: ROOM,
    kind: "followup",
    draft_id: "d-old-me",
    writer: { id: ME.id, name: ME.name, conn: "c-old-tab", since: 1 },
    private: false,
    updated: 1,
    away: true,
    rev: 1,
  });
  const info = drafts.info("followup", "d-old-me")!;
  assert.equal(drafts.ownDrafts().length, 1);
  const card = document.createElement("div");
  card.innerHTML = `<div class="card-body"></div>`;
  drafts.decorate(card, info);
  const buttons = [...card.querySelectorAll("button")];
  assert.deepEqual(buttons.map((b) => b.textContent), ["Resume your draft", "Discard"]);

  buttons[0]!.click();
  assert.deepEqual(last("draft_take"), { t: "draft_take", room: ROOM, kind: "followup", draft_id: "d-old-me" });

  buttons[1]!.click();
  assert.deepEqual(last("draft_end"), { t: "draft_end", room: ROOM, kind: "followup", draft_id: "d-old-me" });
  assert.equal(storage.getItem(`glpi-rt-draft:u${ME.id}:${ROOM}:followup`), null, "Discard clears localStorage fallback");
});

test("localStorage fallback restores in 1 click when no server draft exists for us", async () => {
  const now = 1_700_000_000_000;
  const { document, storage } = setup("en", () => now);
  storage.setItem(
    `glpi-rt-draft:u${ME.id}:${ROOM}:task`,
    JSON.stringify({ html: "<p>Saved locally</p>", private: true, meta: { state: "2" }, savedAt: now - 1000 }),
  );
  const { block, editor } = answerBlock(
    document,
    "TicketTask",
    `<select name="state"><option value="1">Todo</option><option value="2">Done</option></select>`,
  );
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();

  const banner = block.querySelector(".glpi-rt-draft-local")!;
  assert.ok(banner, "local draft restore banner shown");
  const restoreBtn = [...banner.querySelectorAll("button")].find((b) => b.textContent === "Restore")!;
  restoreBtn.click();
  await tick();
  assert.equal(editor.getContent(), "<p>Saved locally</p>");
  assert.equal(block.querySelector<HTMLInputElement>("input[name='is_private']")!.checked, true);
  assert.equal(block.querySelector<HTMLSelectElement>("select[name='state']")!.value, "2");
  assert.equal(block.querySelector(".glpi-rt-draft-local"), null, "banner removed after restore");
});

test("the followed draft ended: we stop following it", () => {
  const { document, drafts, emit, last } = setup();
  emit("draft_info", { room: ROOM, kind: "task", draft_id: "d-t1", writer: BOB, private: false, updated: 1, away: false, rev: 1 });
  const placeholder = document.createElement("div");
  drafts.decorate(placeholder, drafts.info("task", "d-t1")!);
  placeholder.querySelector("button")!.click();
  emit("draft", { room: ROOM, kind: "task", draft_id: "d-t1", draft: null });
  assert.deepEqual(last("draft_watch"), { t: "draft_watch", room: ROOM, kind: "task", draft_id: "d-t1", on: false });
});

test("messages of other rooms or invalid draft_ids are ignored", () => {
  const { drafts, emit, changes } = setup();
  emit("draft_info", { room: "Ticket:2", kind: "followup", draft_id: "d1", writer: BOB, private: false, updated: 1, away: true, rev: 1 });
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "bad/id!", writer: BOB, private: false, updated: 1, away: true, rev: 1 });
  assert.equal(drafts.info("followup"), undefined);
  assert.equal(changes(), 0);
});

test("a followed draft with GLPI's images: shown at once, then with the images inlined", async () => {
  const { document, drafts, emit } = setup();
  (globalThis as any).fetch = async () => ({ ok: true, blob: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) });
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-img", writer: BOB, private: false, updated: 1, away: false, rev: 1 });
  const ph = document.createElement("div");
  drafts.decorate(ph, drafts.info("followup", "d-img")!);
  ph.querySelector("button")!.click(); // join
  drafts.decorate(ph, drafts.info("followup", "d-img")!);
  const frame = ph.querySelector("iframe") as HTMLIFrameElement;
  emit("draft", { room: ROOM, kind: "followup", draft_id: "d-img", draft: { html: `<p><img src="/front/document.send.php?docid=9"></p>`, private: false, writer: BOB, updated: 2, rev: 2 } });
  assert.match(frame.srcdoc, /document\.send\.php\?docid=9/, "first as is");
  for (let i = 0; i < 10; i++) await tick();
  assert.match(frame.srcdoc, /data:image\/png;base64,AQID/, "then inlined (the frame loads nothing itself)");
});

test("an image that cannot be read stays as it is", async () => {
  const { inlineImages } = await import("../src/drafts.ts");
  const html = `<img src="/front/document.send.php?docid=1">`;
  const broken = (async () => ({ ok: true, blob: async () => ({ type: "image/png", arrayBuffer: async () => { throw new Error("aborted"); } }) })) as unknown as typeof fetch;
  assert.equal(await inlineImages(html, new Map(), broken), html);
});

test("a draft ended by its writer is forgotten; too large to share: said", async () => {
  const { document, drafts, emit, sent, changes } = setup();
  emit("draft_info", { room: ROOM, kind: "task", draft_id: "d-t1", writer: BOB, private: false, updated: 1, away: true, rev: 1 });
  emit("draft_info", { room: ROOM, kind: "task", draft_id: "d-t1", writer: null, private: false, updated: 2, away: false, rev: 2 });
  assert.equal(drafts.info("task", "d-t1"), undefined);
  assert.equal(changes(), 2);
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>huge</p>");
  await debounce();
  emit("error", { id: sent.length, code: "too_large" });
  assert.equal(block.querySelector(".glpi-rt-draft-note")?.textContent, "Draft too large to be shared.");
});

test("refused as too_many_drafts: stops sharing, hides Hand off, shows note", async () => {
  const { document, emit, sent } = setup();
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type("<p>v1</p>");
  await debounce();
  const id = sent.length;
  emit("error", { id, code: "too_many_drafts" });
  assert.match(block.querySelector(".glpi-rt-draft-note")?.textContent ?? "", /Too many shared drafts/);
  assert.equal(block.querySelector(".glpi-rt-draft-bar"), null, "Hand off bar hidden");
  editor.type("<p>v2</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1, "no more sends");
});

test("taking over a draft whose answer form is not on this page: nothing breaks", async () => {
  const { emit, sent } = setup();
  emit("draft", { room: ROOM, kind: "solution", draft_id: "d-sol", draft: { html: "<p>x</p>", private: false, writer: ME, updated: 1, rev: 1 } });
  await tick();
  assert.equal(sent.some((m) => m.t === "lock"), false, "no form, no locks taken");
});

test("pasted images: writer uploads once, follower preview and takeover re-inject them", async () => {
  const { document, drafts, emit, sent } = setup();
  const { block, editor } = answerBlock(document);
  const png = "iVBORw0KGgoA";

  // 1. Writer pastes a PNG -> uploaded once via draft_image_put, placeholder sent in draft
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  editor.type(`<p>See <img src="data:image/png;base64,${png}"></p>`);
  await debounce();
  const puts = sent.filter((m) => m.t === "draft_image_put");
  assert.equal(puts.length, 1);
  assert.equal(puts[0].mime, "image/png");
  assert.equal(puts[0].data, png);
  const imgId = puts[0].image_id as string;
  const draftMsg = sent.filter((m) => m.t === "draft").at(-1);
  assert.ok(draftMsg.html.includes(`data-glpi-rt-img="${imgId}"`), "placeholder in draft HTML");
  assert.ok(!draftMsg.html.includes("data:image/png"), "raw base64 not repeated in draft HTML");

  // Second edit keeping the same image does NOT re-upload it.
  editor.type(`<p>See more <img src="data:image/png;base64,${png}"></p>`);
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft_image_put").length, 1, "deduplicated upload");

  // 2. Follower preview resolves placeholder via draft_image_get
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-bob-img", writer: BOB, private: false, updated: 1, away: false, rev: 1 });
  const ph = document.createElement("div");
  drafts.decorate(ph, drafts.info("followup", "d-bob-img")!);
  ph.querySelector("button")!.click(); // join
  drafts.decorate(ph, drafts.info("followup", "d-bob-img")!);
  const frame = ph.querySelector("iframe") as HTMLIFrameElement;
  emit("draft", {
    room: ROOM,
    kind: "followup",
    draft_id: "d-bob-img",
    draft: { html: `<p><img data-glpi-rt-img="${imgId}" alt="image"></p>`, private: false, writer: BOB, updated: 2, rev: 2 },
  });
  await tick();
  const getIdx = sent.findIndex((m) => m.t === "draft_image_get" && m.draft_id === "d-bob-img");
  assert.ok(getIdx >= 0, "follower requested pasted image");
  emit("draft_image", {
    id: getIdx + 1,
    room: ROOM,
    kind: "followup",
    draft_id: "d-bob-img",
    image_id: imgId,
    mime: "image/png",
    data: png,
  });
  for (let i = 0; i < 5; i++) await tick();
  assert.match(frame.srcdoc, new RegExp(`data:image/png;base64,${png}`), "re-injected in follower frame");

  // 3. Takeover resolves placeholder via draft_image_get into TinyMCE
  emit("draft", {
    room: ROOM,
    kind: "followup",
    draft_id: "d-take-img",
    draft: { html: `<p>Taken <img data-glpi-rt-img="${imgId}" alt="image"></p>`, private: false, writer: ME, updated: 3, rev: 3 },
  });
  await tick();
  const takeGetIdx = sent.findIndex((m) => m.t === "draft_image_get" && m.draft_id === "d-take-img");
  assert.ok(takeGetIdx >= 0, "takeover requested pasted image");
  emit("draft_image", {
    id: takeGetIdx + 1,
    room: ROOM,
    kind: "followup",
    draft_id: "d-take-img",
    image_id: imgId,
    mime: "image/png",
    data: png,
  });
  for (let i = 0; i < 5; i++) await tick();
  assert.match(editor.getContent(), new RegExp(`data:image/png;base64,${png}`), "re-injected in editor on takeover");
});

test("writer bar shows discreet Live shared draft status with tooltip, and Draft saved locally when offline", async () => {
  const { document } = setup("fr");
  const { block } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();

  const status = block.querySelector<HTMLElement>(".glpi-rt-draft-bar .glpi-rt-draft-status");
  assert.ok(status, "status badge rendered in writer bar");
  assert.equal(status.classList.contains("is-shared"), true);
  assert.match(status.textContent ?? "", /Brouillon partagé en direct/);
  assert.match(status.getAttribute("title") ?? "", /collègues.*direct/i);

  // Offline writer (conn = null): shows local-saved badge without Hand off button once saved locally.
  const offline = setup("en");
  offline.client.conn = null;
  const offBlock = answerBlock(offline.document, "TicketTask");
  offBlock.block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  assert.equal(offBlock.block.querySelector(".glpi-rt-draft-bar"), null, "no bar before anything is saved locally");
  offBlock.editor.type("<p>Offline note</p>");
  await debounce();
  const localStatus = offBlock.block.querySelector<HTMLElement>(".glpi-rt-draft-bar .glpi-rt-draft-status");
  assert.ok(localStatus, "local status badge shown after local save");
  assert.equal(localStatus.classList.contains("is-local"), true);
  assert.match(localStatus.textContent ?? "", /Draft saved locally/);
  assert.equal(offBlock.block.querySelector(".glpi-rt-draft-bar button"), null, "no Hand off while offline");
});

test("beforeunload prevents unload only while pendingSync is true, and status pill shows Syncing… + requester count", async () => {
  const { document, drafts, emit, last } = setup("en");
  const { block, editor } = answerBlock(document);
  const win = document.defaultView!;

  const fireBeforeUnload = () => {
    const ev = event("beforeunload", { returnValue: undefined as unknown }, { cancelable: true });
    win.dispatchEvent(ev);
    return ev;
  };

  // Idle: does not block unload.
  assert.equal(fireBeforeUnload().defaultPrevented, false, "idle page never blocks unload");

  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  assert.equal(fireBeforeUnload().defaultPrevented, false, "just-opened empty form does not block unload");

  // Typing sets pendingSync -> shows Syncing… and blocks unload until debounce flushes.
  editor.type("<p>Unsynced text</p>");
  const syncingPill = block.querySelector<HTMLElement>(".glpi-rt-draft-status");
  assert.ok(syncingPill?.classList.contains("is-syncing"), "is-syncing class while debounce pending");
  assert.match(syncingPill?.textContent ?? "", /Syncing…/);

  const duringDebounce = fireBeforeUnload();
  assert.equal(duringDebounce.defaultPrevented, true, "unsynced draft blocks unload");
  assert.equal((duringDebounce as any).returnValue, "");

  // Once flushed, pendingSync clears -> pill returns to Live shared draft and unload is allowed.
  await debounce();
  assert.equal(fireBeforeUnload().defaultPrevented, false, "synced draft allows unload");
  const syncedPill = block.querySelector<HTMLElement>(".glpi-rt-draft-status");
  assert.ok(syncedPill?.classList.contains("is-shared"));
  assert.match(syncedPill?.textContent ?? "", /Live shared draft/);

  // Incoming handoff requests show discreet requester count alongside status pill.
  const draftId = last("draft").draft_id;
  emit("draft_request", { room: ROOM, kind: "followup", draft_id: draftId, by: ALICE });
  let reqBadge = block.querySelector<HTMLElement>(".glpi-rt-draft-bar .glpi-rt-draft-requesters");
  assert.ok(reqBadge, "requester indicator shown");
  assert.match(reqBadge.textContent ?? "", /1 handoff request/);
  assert.equal(reqBadge.getAttribute("title"), "Alice");

  emit("draft_request", { room: ROOM, kind: "followup", draft_id: draftId, by: BOB });
  reqBadge = block.querySelector<HTMLElement>(".glpi-rt-draft-bar .glpi-rt-draft-requesters");
  assert.match(reqBadge?.textContent ?? "", /2 handoff requests/);
  assert.equal(reqBadge?.getAttribute("title"), "Alice, Bob");

  // Dismissing requests updates the indicator.
  for (const btn of Array.from(block.querySelectorAll<HTMLButtonElement>(".glpi-rt-draft-request button"))) {
    if (btn.textContent === "Dismiss") btn.click();
  }
  assert.equal(block.querySelector(".glpi-rt-draft-bar .glpi-rt-draft-requesters"), null, "indicator removed after dismiss");

  // Typing then submitting immediately clears pendingSync so submit/navigation is never blocked.
  editor.type("<p>Final edit</p>");
  assert.equal(fireBeforeUnload().defaultPrevented, true);
  block.querySelector("form")!.dispatchEvent(event("submit", {}, { bubbles: true }));
  assert.equal(fireBeforeUnload().defaultPrevented, false, "submit clears pendingSync");

  drafts.destroy();
});

test("resume banner and own-draft card display relative age and plain-text preview snippet", async () => {
  const { document, drafts, emit, storage } = setup("fr");
  const now = Date.now();
  saveLocalDraft(
    ROOM,
    "followup",
    { html: "<p>Bonjour, nous avons <b>redémarré</b> le serveur VPN &amp; vérifié les logs.</p>", private: false, meta: {} },
    storage,
    now - 12 * 60_000,
    ME.id,
  );

  // 1. Local fallback banner shows age and safe text snippet.
  const { block } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  const title = block.querySelector(".glpi-rt-draft-local-title")?.textContent ?? "";
  const preview = block.querySelector(".glpi-rt-draft-local .glpi-rt-draft-preview")?.textContent ?? "";
  assert.match(title, /12 min/);
  assert.equal(preview, "Bonjour, nous avons redémarré le serveur VPN & vérifié les logs.");

  // 2. Server-side own-draft card (from another tab/F5) shows updated age and local preview snippet.
  emit("draft_info", {
    room: ROOM,
    kind: "followup",
    draft_id: "d-own-age",
    writer: { id: ME.id, name: ME.name, conn: "old-conn" },
    private: false,
    updated: Math.floor((now - 5 * 60_000) / 1000),
    away: true,
    rev: 2,
  });
  const card = document.createElement("div");
  drafts.decorate(card, drafts.info("followup", "d-own-age")!);
  assert.match(card.querySelector(".glpi-rt-draft-age")?.textContent ?? "", /5 min/);
  assert.equal(
    card.querySelector(".glpi-rt-draft-own-meta .glpi-rt-draft-preview")?.textContent,
    "Bonjour, nous avons redémarré le serveur VPN & vérifié les logs.",
  );
  drafts.destroy();
});

test("SharedDrafts skips unchanged resends, sends incremental draft_patch after rev confirmation, and recovers on stale error", async () => {
  const { document, drafts, sent, emit } = setup("en");
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();

  const initial = `<p>Detailed diagnostic log for router R1: ${"interface Gi0/1 up ".repeat(8)}</p>`;
  editor.type(initial);
  await debounce();
  const first = sent.find((m) => m.t === "draft");
  assert.ok(first, "initial send uses full draft");
  const draftId = String(first!.draft_id);

  // Confirm rev 1 from server
  emit("draft_info", { room: ROOM, kind: "followup", draft_id: draftId, writer: ME, private: false, updated: 100, away: false, rev: 1 });

  // Re-triggering editor event with identical content sends ZERO WS frames
  const beforeUnchanged = sent.length;
  editor.type(initial);
  await debounce();
  assert.equal(sent.length, beforeUnchanged, "unchanged draft content skipped");

  // Small edit after rev 1 -> sends compact draft_patch referencing base_rev: 1
  const edited = initial.replace("</p>", " — resolved!</p>");
  editor.type(edited);
  await debounce();
  const patchIdx = sent.findIndex((m) => m.t === "draft_patch");
  assert.ok(patchIdx >= 0, "small edit on confirmed rev sends draft_patch");
  const patchMsg = sent[patchIdx]!;
  assert.equal(patchMsg.base_rev, 1);
  assert.equal(patchMsg.draft_id, draftId);
  assert.ok(String(patchMsg.insert).includes("resolved!"));

  // Simulated stale-revision error on that patch -> automatically falls back to full draft resend
  const countBeforeFallback = sent.length;
  emit("error", { id: patchIdx + 1, code: "bad_request", message: "stale draft revision" });
  await tick();
  await tick();
  const fallback = sent.slice(countBeforeFallback).find((m) => m.t === "draft");
  assert.ok(fallback, "stale patch error triggers automatic full draft resend");
  assert.equal(fallback!.html, edited);
  drafts.destroy();
});

test("localStorage draft fallback is scoped by user.id so private drafts never leak across users on shared browsers", async () => {
  const { document, drafts, storage } = setup("en");
  // Another user (Bob, id=99) previously saved a private draft on the same browser & ticket.
  saveLocalDraft(ROOM, "followup", { html: "<p>Confidential technician note</p>", private: true, meta: {} }, storage, Date.now(), 99);
  // Also ensure an unscoped legacy key is NOT loaded for a logged-in user.
  saveLocalDraft(ROOM, "followup", { html: "<p>Legacy unscoped secret</p>", private: true, meta: {} }, storage, Date.now());

  const { block } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  assert.equal(block.querySelector(".glpi-rt-draft-local"), null, "Alice must not see Bob's or unscoped local draft");

  // Offline F5 restore works even when WS hello hasn't arrived yet (client.user === null) via meta tag.
  const meta = document.createElement("meta");
  meta.name = "glpi-realtime-user";
  meta.content = "u99:central:p4";
  document.head.append(meta);
  const offlineClient: DraftClient = {
    conn: null,
    user: null,
    send: () => 1,
    on: () => () => {},
  };
  const offlineDrafts = new SharedDrafts(document, offlineClient, ROOM, "en", { storage });
  const { block: b2 } = answerBlock(document, "TicketTask");
  saveLocalDraft(ROOM, "task", { html: "<p>Bob offline task</p>", private: false, meta: {} }, storage, Date.now(), 99);
  b2.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  assert.ok(b2.querySelector(".glpi-rt-draft-local"), "offline user restores own local draft via glpi-realtime-user meta tag");
  offlineDrafts.destroy();
  drafts.destroy();
});

test("inFlight recovers across coalesced rev jumps and uncorrelatable rate_limited errors so draft_patch stays active", async () => {
  const { document, drafts, emit, sent, last } = setup("en");
  const { block, editor } = answerBlock(document);
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();

  editor.type("<p>First paragraph of a long draft to trigger delta patches cleanly.</p>");
  await debounce();
  const draftId = last("draft").draft_id;

  // Send a second write before the first draft_info arrives (inFlight === 2).
  editor.type("<p>First paragraph of a long draft to trigger delta patches cleanly! More.</p>");
  await debounce();

  // Server coalesces and emits a single draft_info jumping directly to rev 2.
  emit("draft_info", {
    room: ROOM,
    kind: "followup",
    draft_id: draftId,
    writer: { id: ME.id, name: ME.name, conn: ME.conn },
    private: false,
    updated: 100,
    away: false,
    rev: 2,
  });

  // Next tiny edit MUST use incremental draft_patch (not wedged in full draft forever)!
  const countBeforePatch = sent.length;
  editor.type("<p>First paragraph of a long draft to trigger delta patches cleanly! More!!</p>");
  await debounce();
  assert.equal(sent.slice(countBeforePatch).some((m) => m.t === "draft_patch"), true, "coalesced rev jump decrements inFlight to 0");

  // Uncorrelatable rate_limited error (no id) while inFlight > 0 must reset inFlight so future patches still work.
  emit("error", { code: "rate_limited", message: "slow down" });
  editor.type("<p>First paragraph of a long draft to trigger delta patches cleanly! More!!!</p>");
  await debounce();
  emit("draft_info", {
    room: ROOM,
    kind: "followup",
    draft_id: draftId,
    writer: { id: ME.id, name: ME.name, conn: ME.conn },
    private: false,
    updated: 101,
    away: false,
    rev: 4,
  });
  const afterRateLimit = sent.length;
  editor.type("<p>First paragraph of a long draft to trigger delta patches cleanly! More!!!!</p>");
  await debounce();
  assert.equal(sent.slice(afterRateLimit).some((m) => m.t === "draft_patch"), true, "inFlight recovered after rate_limited error");
  drafts.destroy();
});

test("SharedDrafts: slow rev-1 image resolution cannot overwrite newer rev-2 preview iframe", async () => {
  const { document, drafts, emit, sent } = setup("en");

  emit("draft_info", {
    room: ROOM,
    kind: "followup",
    draft_id: "race1",
    writer: BOB,
    private: false,
    updated: 100,
    away: false,
    rev: 1,
  });
  const info = drafts.info("followup", "race1")!;
  const placeholder = document.createElement("div");
  placeholder.innerHTML = `<div class="card-body"></div>`;
  drafts.decorate(placeholder, info);
  const joinBtn = Array.from(placeholder.querySelectorAll("button")).find((b) => b.textContent?.includes("Join"));
  assert.ok(joinBtn, "join button rendered");
  joinBtn.click();
  drafts.decorate(placeholder, info);
  const iframe = placeholder.querySelector("iframe") as HTMLIFrameElement;
  assert.ok(iframe, "preview iframe rendered");

  // Rev 1 arrives with a pasted image placeholder -> triggers draft_image_get.
  emit("draft", {
    room: ROOM,
    kind: "followup",
    draft_id: "race1",
    draft: {
      writer: BOB,
      html: `<p>rev1</p><img data-glpi-rt-img="0000000000000001" alt="image">`,
      private: false,
      updated: 100,
      rev: 1,
    },
  });
  const imgReq = sent.find((m) => m.t === "draft_image_get");
  const imgReqIdx = sent.findIndex((m) => m.t === "draft_image_get");
  assert.ok(imgReq && imgReqIdx >= 0, "draft_image_get sent for rev 1");
  const imgReqId = imgReqIdx + 1;

  // Before rev-1's image arrives, rev 2 arrives with updated text and no image.
  emit("draft", {
    room: ROOM,
    kind: "followup",
    draft_id: "race1",
    draft: {
      writer: BOB,
      html: `<p>rev2 latest text</p>`,
      private: false,
      updated: 101,
      rev: 2,
    },
  });
  assert.ok(iframe.srcdoc.includes("rev2 latest text"), "iframe shows rev 2");

  // Now rev-1's slow image response arrives -> MUST NOT overwrite rev 2!
  emit("draft_image", {
    id: imgReqId,
    room: ROOM,
    kind: "followup",
    draft_id: "race1",
    image_id: "0000000000000001",
    mime: "image/png",
    data: "iVBORw0KGgoA",
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(iframe.srcdoc.includes("rev2 latest text"), `slow rev-1 image must not overwrite rev-2 srcdoc: ${iframe.srcdoc}`);
  assert.ok(!iframe.srcdoc.includes("rev1"), "rev 1 must not reappear");
  drafts.destroy();
});

test("reopening answer block with a new TinyMCE instance re-binds live edits, submit respects defaultPrevented, and failed image/handoff recover", async () => {
  const { document, drafts, emit, sent } = setup();
  const { block, editor: ed1 } = answerBlock(document);
  const area = block.querySelector<HTMLTextAreaElement>("textarea[name='content']")!;

  // 1. Open, edit, close.
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  ed1.type("<p>first</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1);
  block.dispatchEvent(event("hidden.bs.collapse", {}, { bubbles: true }));

  // 2. GLPI destroys TinyMCE and mounts a brand-new Editor instance on the SAME block element.
  let html2 = "";
  const listeners2: Array<() => void> = [];
  const ed2 = {
    initialized: true,
    getContent: () => html2,
    setContent: (h: string) => { html2 = h; },
    on: (_ev: string, fn: () => void) => listeners2.push(fn),
    type: (h: string) => { html2 = h; listeners2.forEach((f) => f()); },
  };
  (globalThis as any).tinymce = { get: (id: string) => (id === area.id ? ed2 : null) };
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  await debounce(); // let initial opened() scheduleSave finish while editor is empty
  ed2.type("<p>second editor instance</p>");
  await debounce();
  const afterReopen = sent.filter((m) => m.t === "draft");
  assert.equal(afterReopen.length, 2, "new TinyMCE instance on reused block must trigger draft share");
  assert.ok(afterReopen[1].html.includes("second editor instance"));

  // 3. Submit prevented by validation / solution lock must NOT stop sharing or wipe draft.
  const form = document.createElement("form");
  block.append(form);
  form.addEventListener("submit", (e) => e.preventDefault());
  form.dispatchEvent(event("submit", {}, { bubbles: true, cancelable: true }));
  ed2.type("<p>still sharing after prevented submit</p>");
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft").length, 3, "prevented submit must not stop sharing");

  // 4. Failed draft_image_put removes image from uploadedImages so retry uploads it again.
  const png = "iVBORw0KGgoA";
  ed2.type(`<p><img src="data:image/png;base64,${png}"></p>`);
  await debounce();
  const putIdx = sent.findIndex((m) => m.t === "draft_image_put");
  assert.ok(putIdx >= 0);
  emit("error", { id: putIdx + 1, code: "internal", message: "temporarily unavailable" });
  ed2.type(`<p>retry <img src="data:image/png;base64,${png}"></p>`);
  await debounce();
  assert.equal(sent.filter((m) => m.t === "draft_image_put").length, 2, "failed image upload retried on next save");

  // 5. Failed draft_handoff restores writer's shared state.
  const handoffBtn = block.querySelector<HTMLButtonElement>(".glpi-rt-draft-bar button");
  assert.ok(handoffBtn, "Hand off button present");
  handoffBtn.click();
  const handoffIdx = sent.findIndex((m) => m.t === "draft_handoff");
  assert.ok(handoffIdx >= 0);
  emit("error", { id: handoffIdx + 1, code: "internal", message: "temporarily unavailable" });
  ed2.type("<p>after failed handoff</p>");
  await debounce();
  assert.ok(
    sent.filter((m) => m.t === "draft").some((m) => m.html.includes("after failed handoff")),
    "failed handoff restores writer sharing",
  );

  // 6. Handoff failing with `locked` (someone else already took over) must NOT restore shared mode.
  const handoffBtn2 = block.querySelector<HTMLButtonElement>(".glpi-rt-draft-bar button");
  assert.ok(handoffBtn2, "Hand off button restored");
  handoffBtn2.click();
  const handoffIdx2 = sent.map((m) => m.t).lastIndexOf("draft_handoff");
  emit("error", { id: handoffIdx2 + 1, code: "locked", message: "someone else writes it" });
  const draftsBeforeLocked = sent.filter((m) => m.t === "draft").length;
  ed2.type("<p>should stay local after locked handoff</p>");
  await debounce();
  assert.equal(
    sent.filter((m) => m.t === "draft").length,
    draftsBeforeLocked,
    "locked handoff error must not restore live sharing",
  );
  drafts.destroy();
});

test("duplicate own-conn ServerMsg::Draft does not clobber active writer editor and continueWith uses document DOMParser", async () => {
  const { document, drafts, emit } = setup("en");
  const { block, editor } = answerBlock(document);
  const prevGlobalDP = globalThis.DOMParser;
  // Simulate environments where DOMParser lives on document.defaultView (not globalThis).
  delete (globalThis as { DOMParser?: unknown }).DOMParser;
  try {
    let setCalls = 0;
    let current = "";
    const origSet = editor.setContent.bind(editor);
    editor.setContent = (h: string) => {
      setCalls++;
      current = h;
      origSet(h);
    };
    editor.getContent = () => current;

    // 1. Initial takeover delivers draft with a GLPI @mention.
    emit("draft", {
      room: ROOM,
      kind: "followup",
      draft_id: "d-dup",
      draft: {
        writer: ME,
        html: '<p>Ping <span data-user-mention="true" data-user-id="12">@Bob</span></p>',
        private: false,
        updated: 100,
        rev: 1,
      },
    });
    await tick();
    await tick();
    assert.equal(setCalls, 1, "initial takeover populates editor once");
    assert.ok(
      current.includes('data-user-mention="true"') && current.includes('data-user-id="12"'),
      `continueWith must use document DOMParser and keep @mention: ${current}`,
    );

    // User keeps typing locally.
    current = '<p>Ping <span data-user-mention="true" data-user-id="12">@Bob</span> — added more text</p>';

    // 2. Duplicate/echoed own-conn draft frame arrives for the same (kind, draft_id).
    emit("draft", {
      room: ROOM,
      kind: "followup",
      draft_id: "d-dup",
      draft: {
        writer: ME,
        html: "<p>stale echo</p>",
        private: false,
        updated: 101,
        rev: 2,
      },
    });
    await tick();
    assert.equal(setCalls, 1, "duplicate own-conn draft must NOT re-run continueWith/setContent");
    assert.ok(current.includes("added more text"), "user's in-progress typing must not be overwritten");

    // 3. After handing off (shared becomes false), receiving the same draft_id back MUST call continueWith!
    emit("draft_info", { room: ROOM, kind: "followup", draft_id: "d-dup", writer: ME, private: false, updated: 102, away: false, rev: 2 });
    const handoffBtn = block.querySelector<HTMLButtonElement>(".glpi-rt-draft-bar button");
    assert.ok(handoffBtn, "Hand off button present");
    handoffBtn.click();
    emit("draft", {
      room: ROOM,
      kind: "followup",
      draft_id: "d-dup",
      draft: {
        writer: ME,
        html: "<p>Returned from Bob</p>",
        private: false,
        updated: 103,
        rev: 3,
      },
    });
    await tick();
    await tick();
    assert.equal(setCalls, 2, "reclaiming same draft_id after handoff must run continueWith");
    assert.equal(current, "<p>Returned from Bob</p>");
  } finally {
    if (prevGlobalDP !== undefined) globalThis.DOMParser = prevGlobalDP;
    block.remove();
    drafts.destroy();
  }
});
