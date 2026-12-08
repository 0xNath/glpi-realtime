import assert from "node:assert/strict";
import { test } from "node:test";

import {
  captureMeta,
  cleanHtml,
  clearLocalDraft,
  DRAFT_BLOCKS,
  draftKey,
  frameDoc,
  inlineImages,
  isValidDraftId,
  loadLocalDraft,
  LOCAL_MAX_BYTES,
  LOCAL_TTL_MS,
  MAX_META_KEY,
  MAX_META_KEYS,
  MAX_META_VAL,
  newDraftId,
  restoreMeta,
  saveLocalDraft,
  SharedDrafts,
  type DraftClient,
} from "../src/drafts.ts";
import { event, page, tick } from "./dom.ts";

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

test("pasted images and scripts are not shared", () => {
  const html = `<p>Voir <img src="data:image/png;base64,AAAA" alt="x"> et <img src="/front/document.send.php?docid=3"></p><script>alert(1)</script>`;
  const out = cleanHtml(html);
  assert.ok(!out.includes("data:"), "data URLs removed");
  assert.ok(out.includes("[image]"));
  assert.ok(out.includes("/front/document.send.php?docid=3"), "uploaded documents kept");
  assert.ok(!out.includes("<script"), "scripts removed");
});

test("the frame forbids every load, the sandbox every script, and styles richtext elements", () => {
  const { window } = page("<!doctype html><html><body></body></html>");
  const html = `<table><tbody><tr><th>A</th><td>B</td></tr></tbody></table><blockquote>q</blockquote><pre><code>x()</code></pre>`;
  const doc = frameDoc(html, window.DOMParser);
  assert.match(doc, /default-src 'none'/);
  assert.match(doc, /table\{border-collapse:collapse/);
  assert.match(doc, /blockquote\{/);
  assert.match(doc, /pre,code\{/);
  assert.ok(doc.includes(`<body>${html}</body>`));
});

test("which answer forms are shared", () => {
  assert.equal(DRAFT_BLOCKS.ITILFollowup, "followup");
  assert.equal(DRAFT_BLOCKS.ChangeTask, "task");
  assert.equal(DRAFT_BLOCKS.ITILSolution, "solution");
  assert.equal((DRAFT_BLOCKS as Record<string, string>).TicketValidation, undefined, "approvals are not drafts");
});

test("draft_id generation and validation follow [A-Za-z0-9_-]{1,32}", () => {
  for (let i = 0; i < 20; i++) {
    const id = newDraftId();
    assert.ok(isValidDraftId(id), `generated id ${id} is valid`);
    assert.equal(id.length, 12);
  }
  assert.equal(isValidDraftId(""), false);
  assert.equal(isValidDraftId("a".repeat(33)), false);
  assert.equal(isValidDraftId("bad/id"), false);
  assert.equal(isValidDraftId("bad:id"), false);
  assert.equal(isValidDraftId("ok_id-123"), true);
  assert.equal(draftKey("followup", "abc_1"), "followup:abc_1");
});

test("captureMeta extracts form fields while excluding hidden/CSRF/content/empty defaults and enforcing limits", () => {
  const { document } = page();
  const block = document.createElement("div");
  block.innerHTML = `<form>
    <input type="hidden" name="_glpi_csrf_token" value="tok">
    <input type="hidden" name="items_id" value="42">
    <input type="hidden" name="is_private" value="0">
    <textarea name="content">body</textarea>
    <input type="checkbox" name="is_private" checked>
    <input type="checkbox" name="pending">
    <select name="state"><option value="1">Todo</option><option value="2" selected>Done</option></select>
    <select name="taskcategories_id"><option value="0" selected>---</option><option value="7">Cat</option></select>
    <select name="users_id_tech"><option value="0">---</option><option value="12" selected>Alice</option></select>
    <input type="text" name="actiontime" value="1800">
    <input type="text" name="empty_field" value="">
    <input type="text" name="_internal" value="skip">
    <input type="text" name="${"k".repeat(MAX_META_KEY + 1)}" value="too-long-key">
    <input type="text" name="long_val" value="${"v".repeat(MAX_META_VAL + 1)}">
    <input type="text" name="disabled_field" value="nope" disabled>
  </form>`;

  const meta = captureMeta(block);
  assert.deepEqual(meta, {
    is_private: "1",
    state: "2",
    users_id_tech: "12",
    actiontime: "1800",
  });

  // Cap at MAX_META_KEYS (16)
  const many = document.createElement("div");
  many.innerHTML = Array.from({ length: 25 }, (_, i) => `<input type="text" name="f${i}" value="v${i}">`).join("");
  assert.equal(Object.keys(captureMeta(many)).length, MAX_META_KEYS);
});

test("restoreMeta restores checkboxes, selects, inputs, fires change events (and jQuery change), and ignores unsafe keys", () => {
  const { document } = page();
  const block = document.createElement("div");
  block.innerHTML = `<form>
    <input type="hidden" name="_glpi_csrf_token" value="orig">
    <input type="checkbox" name="is_private">
    <select name="requesttypes_id"><option value="0" selected>---</option><option value="4">Email</option></select>
    <input type="text" name="actiontime" value="">
  </form>`;
  const fired: string[] = [];
  block.addEventListener("change", (e) => fired.push((e.target as Element).getAttribute("name") ?? ""));
  const jqTriggered: string[] = [];
  (globalThis as any).jQuery = (el: Element) => ({
    trigger: (ev: string) => jqTriggered.push(`${el.getAttribute("name")}:${ev}`),
  });

  restoreMeta(block, {
    is_private: "1",
    requesttypes_id: "4",
    actiontime: "900",
    _glpi_csrf_token: "hacked",
    __proto__: "bad",
  });

  assert.equal(block.querySelector<HTMLInputElement>("input[name='is_private']")!.checked, true);
  assert.equal(block.querySelector<HTMLSelectElement>("select[name='requesttypes_id']")!.value, "4");
  assert.equal(block.querySelector<HTMLInputElement>("input[name='actiontime']")!.value, "900");
  assert.equal(block.querySelector<HTMLInputElement>("input[name='_glpi_csrf_token']")!.value, "orig", "hidden CSRF untouched");
  assert.deepEqual(fired, ["is_private", "requesttypes_id", "actiontime"]);
  assert.deepEqual(jqTriggered, ["requesttypes_id:change"]);
  delete (globalThis as any).jQuery;
});

test("localStorage fallback: save, load, TTL 24h expiry, 48 KiB cap, and clear", () => {
  const storage = fakeStorage();
  const t0 = 1_700_000_000_000;

  // Save and load within TTL
  assert.equal(saveLocalDraft("Ticket:10", "followup", { html: "<p>hi</p>", private: true, meta: { state: "2" } }, storage, t0), true);
  const loaded = loadLocalDraft("Ticket:10", "followup", storage, t0 + 1000);
  assert.deepEqual(loaded, { html: "<p>hi</p>", private: true, meta: { state: "2" }, savedAt: t0 });

  // Expired after 24h
  assert.equal(loadLocalDraft("Ticket:10", "followup", storage, t0 + LOCAL_TTL_MS + 1), null);
  assert.equal(storage.length, 0, "expired entry removed");

  // Over 48 KiB rejected
  assert.equal(saveLocalDraft("Ticket:10", "followup", { html: "x".repeat(LOCAL_MAX_BYTES), private: false, meta: {} }, storage, t0), false);
  assert.equal(loadLocalDraft("Ticket:10", "followup", storage, t0), null);

  // Clear removes entry
  assert.equal(saveLocalDraft("Ticket:10", "task", { html: "<p>ok</p>", private: false, meta: {} }, storage, t0), true);
  clearLocalDraft("Ticket:10", "task", storage);
  assert.equal(loadLocalDraft("Ticket:10", "task", storage, t0), null);

  // Corrupted JSON is discarded safely
  storage.setItem("glpi-rt-draft:Ticket:10:solution", "{not-json");
  assert.equal(loadLocalDraft("Ticket:10", "solution", storage, t0), null);
  assert.equal(storage.getItem("glpi-rt-draft:Ticket:10:solution"), null);
});

test("multi-drafts, draft_request/draft_handoff, and own-draft F5 resume/discard", async () => {
  const { document } = page();
  delete (globalThis as any).tinymce;
  const sent: any[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: DraftClient = {
    conn: "c-me",
    user: { id: 1 },
    send: (m) => (sent.push(m), sent.length),
    on: (t, h) => (handlers.set(t, [...(handlers.get(t) ?? []), h]), () => {}),
  };
  const emit = (t: string, m: any) => (handlers.get(t) ?? []).forEach((h) => h(m));
  const storage = fakeStorage();
  const drafts = new SharedDrafts(document, client, "Ticket:9", "fr", { storage });

  // Two colleagues writing followups simultaneously
  emit("draft_info", { room: "Ticket:9", kind: "followup", draft_id: "d-bob", writer: { id: 2, name: "Bob", conn: "c-bob", since: 1 }, private: false, updated: 1, away: false, rev: 1 });
  emit("draft_info", { room: "Ticket:9", kind: "followup", draft_id: "d-carol", writer: { id: 3, name: "Carol", conn: "c-carol", since: 1 }, private: false, updated: 2, away: true, rev: 1 });
  // Own draft left before F5
  emit("draft_info", { room: "Ticket:9", kind: "task", draft_id: "d-me-f5", writer: { id: 1, name: "Me", conn: "c-me-prev", since: 1 }, private: true, updated: 3, away: true, rev: 2 });

  assert.equal(drafts.all().length, 3);
  assert.equal(drafts.ownDrafts().length, 1);

  // Bob's active draft -> French "Demander la main"
  const bobCard = document.createElement("div");
  drafts.decorate(bobCard, drafts.info("followup", "d-bob")!);
  const reqBtn = [...bobCard.querySelectorAll("button")].find((b) => b.textContent === "Demander la main")!;
  reqBtn.click();
  assert.deepEqual(sent.at(-1), { t: "draft_request", room: "Ticket:9", kind: "followup", draft_id: "d-bob" });

  // Carol's away draft -> "Prendre la suite"
  const carolCard = document.createElement("div");
  drafts.decorate(carolCard, drafts.info("followup", "d-carol")!);
  const takeBtn = [...carolCard.querySelectorAll("button")].find((b) => b.textContent === "Prendre la suite")!;
  takeBtn.click();
  assert.deepEqual(sent.at(-1), { t: "draft_take", room: "Ticket:9", kind: "followup", draft_id: "d-carol" });

  // Own draft from F5 -> "Reprendre votre brouillon" + "Supprimer"
  const ownCard = document.createElement("div");
  drafts.decorate(ownCard, drafts.info("task", "d-me-f5")!);
  const ownBtns = [...ownCard.querySelectorAll("button")].map((b) => b.textContent);
  assert.deepEqual(ownBtns, ["Reprendre votre brouillon", "Supprimer"]);
  ownCard.querySelectorAll("button")[0]!.click();
  assert.deepEqual(sent.at(-1), { t: "draft_take", room: "Ticket:9", kind: "task", draft_id: "d-me-f5" });
  ownCard.querySelectorAll("button")[1]!.click();
  assert.deepEqual(sent.at(-1), { t: "draft_end", room: "Ticket:9", kind: "task", draft_id: "d-me-f5" });

  // Writer receives draft_request and accepts via draft_handoff
  const block = document.createElement("div");
  block.id = "new-ITILFollowup-block";
  block.innerHTML = `<div class="card-body"><form><textarea name="content" id="c_fr"></textarea></form></div>`;
  document.body.append(block);
  (globalThis as any).tinymce = {
    get: (id: string) => (id === "c_fr" ? { initialized: true, getContent: () => "<p>x</p>", setContent() {}, on() {} } : null),
  };
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  // Trigger voluntary handoff with French label
  const handOffBtn = [...block.querySelectorAll("button")].find((b) => b.textContent === "Céder la main")!;
  handOffBtn.click();
  assert.equal(sent.at(-1).t, "draft_handoff");
  assert.equal(sent.at(-1).to_conn, undefined);
});

test("the editor is found at once, or once it starts", async () => {
  const { findEditor } = await import("../src/drafts.ts");
  const ed = { initialized: true, getContent: () => "<p>x</p>", setContent() {}, on() {} };
  const block = { querySelector: () => ({ id: "content_1" }) } as unknown as Element;
  const tm = { get: (id: string) => (id === "content_1" ? ed : null) };
  assert.equal(await findEditor(block, 0, tm), ed, "timeout 0 still looks once");
  let ready = false;
  setTimeout(() => (ready = true), 250);
  const late = { get: () => (ready ? ed : null) };
  assert.equal(await findEditor(block, 2000, late), ed, "waits for TinyMCE");
  assert.equal(await findEditor(block, 0, { get: () => null }), null);
});

test("GLPI images of a followed draft are inlined, nothing else", async () => {
  const { imageSources, inlineImages } = await import("../src/drafts.ts");
  const html = `<p><img src="/front/document.send.php?docid=3&amp;itemtype=Ticket"><img src="https://evil.example/x.png"><img src="//evil.example/y.png"></p>`;
  assert.deepEqual(imageSources(html), ["/front/document.send.php?docid=3&itemtype=Ticket"], "same origin only");
  const asked: string[] = [];
  const fake = (async (url: string) => {
    asked.push(url);
    return { ok: true, blob: async () => new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" }) };
  }) as unknown as typeof fetch;
  const out = await inlineImages(html, new Map(), fake);
  assert.match(out, /src="data:image\/png;base64,iVBORw=="/);
  assert.ok(out.includes("https://evil.example/x.png"), "foreign images untouched (the frame's CSP blocks them)");
  assert.deepEqual(asked, ["/front/document.send.php?docid=3&itemtype=Ticket"]);
  const notImage = (async () => ({ ok: true, blob: async () => new Blob(["<html>"], { type: "text/html" }) })) as unknown as typeof fetch;
  assert.ok((await inlineImages(html, new Map(), notImage)).includes('src="/front/document.send.php'), "not an image: left as is");
});

test("a followed draft cannot make the follower's session request other GLPI pages", async () => {
  const { imageSources } = await import("../src/drafts.ts");
  // The writer chooses the HTML; the follower's page fetches its images with its own
  // cookies: only GLPI's document endpoint, never a page with side effects (logout...).
  const html = `<img src="/front/logout.php"><img src="/ajax/whatever.php?x=1"><img src="/front/document.send.php/../logout.php"><img src="/glpi/front/document.send.php?docid=4">`;
  assert.deepEqual(imageSources(html), ["/glpi/front/document.send.php?docid=4"]);
});

test("extractPastedImages extracts and deduplicates allowed images, rejects SVG and oversized", async () => {
  const { extractPastedImages, draftImageIds, reinjectDraftImages } = await import("../src/drafts.ts");
  const png = "iVBORw0KGgoA";
  const svg = "PHN2Zz48L3N2Zz4=";
  const huge = "A".repeat(350_000);
  const html =
    `<p><img src="data:image/png;base64,${png}">` +
    `<img src="data:image/png;base64,${png}">` +
    `<img src="data:image/svg+xml;base64,${svg}">` +
    `<img src="data:image/png;base64,${huge}"><script>alert(1)</script></p>`;
  const res = await extractPastedImages(html);
  assert.equal(res.images.length, 1, "identical PNG deduplicated, SVG and huge skipped");
  assert.equal(res.images[0]!.mime, "image/png");
  assert.equal(res.images[0]!.data, png);
  assert.match(res.images[0]!.imageId, /^[a-f0-9]{16,64}$/);
  assert.ok(!res.html.includes("data:image/"), "no raw data URLs left in shared HTML");
  assert.ok(!res.html.includes("<script"), "scripts stripped");
  assert.equal(res.html.split("[image]").length - 1, 2, "SVG and huge fell back to [image]");
  assert.deepEqual(draftImageIds(res.html), [res.images[0]!.imageId]);

  // Re-inject valid image, reject SVG from untrusted server payload
  const okHtml = reinjectDraftImages(
    res.html,
    new Map([[res.images[0]!.imageId, { mime: "image/png", data: png }]]),
  );
  assert.equal(okHtml.split(`src="data:image/png;base64,${png}"`).length - 1, 2);

  const badSvg = reinjectDraftImages(
    res.html,
    new Map([[res.images[0]!.imageId, { mime: "image/svg+xml", data: svg }]]),
  );
  assert.ok(!badSvg.includes("svg"), "SVG never re-injected");
});

test("draftPreview extracts safe plain-text snippet and draftAge formats relative age", async () => {
  const { draftPreview, draftAge } = await import("../src/drafts.ts");
  assert.equal(draftPreview("<p>Hello <b>world</b> &amp; team</p>"), "Hello world & team");
  assert.equal(draftPreview("<script>alert(1)</script><p>Safe&nbsp;text</p>"), "Safe text");
  assert.equal(draftPreview('<p><img src="data:image/png;base64,abc"></p>'), "[image]");
  assert.equal(draftPreview("   <p></p>  "), "");
  const long = draftPreview(`<p>${"a".repeat(120)}</p>`, 20);
  assert.equal(long.length, 20);
  assert.ok(long.endsWith("…"));

  const ago = { now: "just now", m: (n: number) => `${n} min ago`, h: (n: number) => `${n} h ago`, d: (n: number) => `${n} d ago` };
  const now = 1_700_000_000_000;
  assert.equal(draftAge(now - 20_000, now, ago), "just now");
  assert.equal(draftAge(now - 12 * 60_000, now, ago), "12 min ago");
  assert.equal(draftAge(now - 3 * 3_600_000, now, ago), "3 h ago");
  assert.equal(draftAge(now - 2 * 86_400_000, now, ago), "2 d ago");
});

test("sanitizeDraftHtml strips scripts, inline event handlers, and javascript: URLs while preserving safe markup and pasted images", async () => {
  const { sanitizeDraftHtml } = await import("../src/drafts.ts");
  const { window } = page("<!doctype html><html><body></body></html>");
  const prevDP = globalThis.DOMParser;
  globalThis.DOMParser = window.DOMParser;
  try {
    const dirty =
      `<p>Hello <b>world</b></p>` +
      `<img src="x" onerror="window.top.__rtPwned='img'">` +
      `<script>window.top.__rtPwned='script'</script>` +
      `<a href="javascript:alert(1)" onclick="alert(2)">link</a>` +
      `<a href="https://example.com/ok">ok</a>` +
      `<img src="data:image/png;base64,iVBORw0KGgoA" alt="image">` +
      `<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="bad">`;
    const clean = sanitizeDraftHtml(dirty);
    assert.ok(clean.includes("Hello"), "safe text kept");
    assert.ok(clean.includes("<b>world</b>"), "safe formatting kept");
    assert.ok(clean.includes('href="https://example.com/ok"'), "safe link kept");
    assert.ok(clean.includes("data:image/png;base64,iVBORw0KGgoA"), "safe pasted PNG kept");
    assert.ok(!/onerror|onclick|<script|javascript:|svg\+xml/i.test(clean), `unsafe markup stripped: ${clean}`);
  } finally {
    globalThis.DOMParser = prevDP;
  }
});

test("script stripping handles malformed end tags, nested tags, and unclosed tags; draftPreview avoids double-unescaping", async () => {
  const { cleanHtml, draftPreview, extractPastedImages, sanitizeDraftHtml } = await import("../src/drafts.ts");
  const { window } = page("<!doctype html><html><body></body></html>");
  const prevDP = globalThis.DOMParser;
  globalThis.DOMParser = window.DOMParser;
  try {
    const malformed = `<p>ok</p><script>bad()</script\t\n bar><scr<script></script>ipt>nested()</script><script>unclosed`;
    for (const out of [cleanHtml(malformed), sanitizeDraftHtml(malformed), (await extractPastedImages(malformed)).html]) {
      assert.ok(!/<script/i.test(out), `no <script left in: ${out}`);
      assert.ok(!out.includes("bad()") && !out.includes("nested()") && !out.includes("unclosed"), `script payload stripped: ${out}`);
      assert.ok(out.includes("ok"), `safe content preserved: ${out}`);
    }
    assert.equal(draftPreview("<p>&amp;lt;b&amp;gt;text&amp;lt;/b&amp;gt;</p>"), "&lt;b&gt;text&lt;/b&gt;");
    assert.equal(draftPreview("<script>x()</script\t\n bar><p>visible</p>"), "visible");
  } finally {
    globalThis.DOMParser = prevDP;
  }
});

test("computeDraftPatch computes UTF-8 safe prefix/suffix diffs and draftDebounceMs scales with size", async () => {
  const { computeDraftPatch, draftDebounceMs, DRAFT_DEBOUNCE_MIN_MS, DRAFT_DEBOUNCE_MAX_MS } = await import("../src/drafts.ts");
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const apply = (prev: string, p: { prefix: number; suffix: number; insert: string }) => {
    const a = enc.encode(prev);
    const ins = enc.encode(p.insert);
    const out = new Uint8Array(p.prefix + ins.length + p.suffix);
    out.set(a.subarray(0, p.prefix), 0);
    out.set(ins, p.prefix);
    out.set(a.subarray(a.length - p.suffix), p.prefix + ins.length);
    return dec.decode(out);
  };

  // Identical -> null
  const base = `<p>Équipe 🚀 intervention détaillée sur le commutateur principal du bâtiment Nord : ${"logs vérifiés ".repeat(10)}</p>`;
  assert.equal(computeDraftPatch(base, base), null);

  // Small append in the middle of multibyte UTF-8 text -> tiny patch reconstructing exact HTML
  const next = base.replace("</p>", " — commutateur redémarré ✅</p>");
  const patch = computeDraftPatch(base, next);
  assert.ok(patch !== null, "large draft with small edit produces incremental patch");
  assert.equal(apply(base, patch!), next, "applying UTF-8 byte patch reproduces exact target");
  assert.ok(patch!.insert.length < next.length / 4, "patch is much smaller than full draft");

  // Tiny draft (< 64 unchanged bytes) or full rewrite -> null (falls back to full draft)
  assert.equal(computeDraftPatch("<p>hi</p>", "<p>hello</p>"), null);
  assert.equal(computeDraftPatch("<p>".padEnd(100, "a") + "</p>", "<p>".padEnd(100, "b") + "</p>"), null);

  // Adaptive debounce
  assert.equal(draftDebounceMs(0), DRAFT_DEBOUNCE_MIN_MS);
  assert.equal(draftDebounceMs(4096), DRAFT_DEBOUNCE_MIN_MS);
  assert.ok(draftDebounceMs(10_240) > DRAFT_DEBOUNCE_MIN_MS && draftDebounceMs(10_240) < DRAFT_DEBOUNCE_MAX_MS);
  assert.equal(draftDebounceMs(20_000), DRAFT_DEBOUNCE_MAX_MS);
});

test("sanitizeDraftHtml blocks noscript mXSS, slash/quoted on* bypasses, GET CSRF img src, and CSS url()", async () => {
  const { sanitizeDraftHtml } = await import("../src/drafts.ts");
  const { window } = page("<!doctype html><html><body></body></html>");
  const prevDP = globalThis.DOMParser;
  globalThis.DOMParser = window.DOMParser;
  try {
    const mxss1 = `<noscript><p title="</noscript>&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;"></noscript>`;
    const mxss2 = `<noscript><p title="</noscript><img/src=x/onerror=alert(1)>"></noscript>`;
    const slashOn = `<img/src=x/onerror=alert(1)>`;
    const quotedGt = `<img title=">" onerror="alert(1)">`;
    const bareLt = `< <img src=x onerror=alert(1)>`;
    const commentDesync = `<!-- ><img title=" --><img onerror=alert(1)>">`;
    const tightAttr = `<img src="x"onerror=alert(1)>`;
    const leadingEq = `<img =" onerror=alert(1) ">`;
    const unclosedEof = `<img src=x onerror=alert(1)`;
    const crossTag = `<scr<style></style>ipt>alert(1)</scr<style></style>ipt>`;
    const textareaTrick = `<textarea><a title="</textarea><img onerror=alert(1)>">`;
    const mceOverride = `<a href="https://example.com" data-mce-href="javascript:alert(1)" data-mce-style="color:red">hi</a><img data-glpi-rt-img="0123456789abcdef" data-mce-src="/front/logout.php">`;
    const csrfImg = `<img src="/front/logout.php" alt="bye"><img src="https://evil.example/track.gif"><img src="/front/document.send.php?docid=42" alt="doc">`;
    const cssUrl = `<p style="color: red; background: url(https://evil.example/x); text-align: center">ok</p>`;
    const cssHexEscape = `<p style="background-image:\\75\\72\\6c(/front/logout.php)">hex</p>`;
    const cssImageSet = `<p style='background-image:image-set("/front/logout.php" 1x)'>imgset</p>`;

    for (const payload of [mxss1, mxss2, slashOn, quotedGt, bareLt, commentDesync, tightAttr, leadingEq, unclosedEof, crossTag, textareaTrick]) {
      const out = sanitizeDraftHtml(payload);
      assert.ok(!/<script|<noscript|\bon[a-z]+\s*=/i.test(out), `mXSS/event handler escaped sanitizer: ${out}`);
      const reparsed = new window.DOMParser().parseFromString(`<!doctype html><html><body>${out}</body></html>`, "text/html");
      assert.equal(
        reparsed.body.querySelector("script, noscript, iframe, svg, math, style, object, embed, textarea"),
        null,
        `reparse produced dangerous element from: ${out}`,
      );
      for (const el of Array.from(reparsed.body.querySelectorAll("*"))) {
        for (const attr of Array.from(el.attributes)) {
          assert.ok(!/^on/i.test(attr.name), `reparse produced event attribute ${attr.name} in: ${out}`);
        }
      }
    }
    const cleanMce = sanitizeDraftHtml(mceOverride);
    assert.ok(!cleanMce.includes("data-mce-"), `TinyMCE data-mce-* overrides must be stripped: ${cleanMce}`);
    assert.ok(cleanMce.includes('data-glpi-rt-img="0123456789abcdef"'), `valid pasted-image placeholder preserved: ${cleanMce}`);

    const cleanImg = sanitizeDraftHtml(csrfImg);
    assert.ok(!cleanImg.includes("/front/logout.php"), `GET CSRF img src must be stripped: ${cleanImg}`);
    assert.ok(!cleanImg.includes("evil.example"), `external tracking pixel src must be stripped: ${cleanImg}`);
    assert.ok(cleanImg.includes("/front/document.send.php?docid=42"), `GLPI document img kept: ${cleanImg}`);

    const cleanCss = sanitizeDraftHtml(cssUrl);
    assert.ok(!/url\s*\(/i.test(cleanCss), `CSS url() must be stripped: ${cleanCss}`);
    assert.ok(cleanCss.includes("color: red") && cleanCss.includes("text-align: center"), `safe CSS properties kept: ${cleanCss}`);
    assert.ok(!/style=/i.test(sanitizeDraftHtml(cssHexEscape)), "CSS backslash hex-escape rejected");
    assert.ok(!/style=/i.test(sanitizeDraftHtml(cssImageSet)), "CSS image-set() rejected");
  } finally {
    globalThis.DOMParser = prevDP;
  }

  // Non-DOM fallback must fail closed (never emit raw tags or event handlers).
  const prevNoDom = globalThis.DOMParser;
  delete (globalThis as Record<string, unknown>).DOMParser;
  try {
    const fallback = sanitizeDraftHtml(`<p>Safe</p><object data="x"><img src=x onerror=alert(1)>`);
    assert.ok(!/<|onerror|alert/i.test(fallback) && fallback.includes("Safe"), `non-DOM fallback must fail closed: ${fallback}`);
  } finally {
    globalThis.DOMParser = prevNoDom;
  }
});

test("frameDoc sanitizes preview HTML (blocks meta-refresh CSP bypass, style, form) and inlineImages blocks SVG", async () => {
  const { window } = page("<!doctype html><html><body></body></html>");
  const prevDP = globalThis.DOMParser;
  globalThis.DOMParser = window.DOMParser;
  try {
    const evil = `<p>Hello</p><meta http-equiv="refresh" content="0;url=https://attacker.example/beacon"><style>body{background:url(https://attacker.example/x)}</style><form action="https://attacker.example"><button>go</button></form>`;
    const doc = frameDoc(evil);
    assert.ok(doc.includes("<p>Hello</p>"), "safe content preserved");
    assert.ok(!doc.includes("attacker.example"), `meta-refresh/style/form stripped from frameDoc: ${doc}`);
    assert.ok(!/<meta[^>]*refresh/i.test(doc), "meta refresh stripped");
    assert.ok(!/<form\b/i.test(doc), "form stripped");
  } finally {
    globalThis.DOMParser = prevDP;
  }

  // inlineImages rejects image/svg+xml while accepting image/png.
  const cache = new Map<string, Promise<string | null>>();
  const fakeFetch = (async (url: string | URL | Request) => {
    const s = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    if (s.includes("docid=1")) {
      return { ok: true, blob: async () => new Blob(["<svg onload=alert(1)/>"], { type: "image/svg+xml" }) };
    }
    return { ok: true, blob: async () => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png; charset=binary" }) };
  }) as unknown as typeof fetch;
  const html = `<img src="/front/document.send.php?docid=1"><img src="/front/document.send.php?docid=2">`;
  const out = await inlineImages(html, cache, fakeFetch);
  assert.ok(!out.includes("data:image/svg+xml"), `SVG must never be inlined: ${out}`);
  assert.ok(out.includes("data:image/png;base64,"), `PNG must be inlined cleanly: ${out}`);
});

test("Pass 3: sanitizeDraftHtml, comments, and image regexes stay strictly O(N) on 48 KiB adversarial payloads", async () => {
  const { sanitizeDraftHtml, draftImageIds, extractPastedImages, draftPreview } = await import("../src/drafts.ts");
  const { window } = page("<!doctype html><html><body></body></html>");
  // Deeply nested `<scr<scr...<script></script>...ipt>` (2500 levels, ~30 KiB) — bounded passes fail closed in O(N).
  const depth = 2500;
  const nested = "<scr".repeat(depth) + "<script>alert(1)</script>" + "ipt>".repeat(depth);
  const t0 = performance.now();
  const out = sanitizeDraftHtml(nested, window.DOMParser);
  const dt = performance.now() - t0;
  assert.ok(!/<script/i.test(out) && !out.includes("<"), `deeply nested payload must fail closed without HTML tags: ${out.slice(0, 80)}`);
  assert.ok(dt < 50, `expected bounded linear time (< 50 ms), took ${dt.toFixed(1)} ms`);

  // O(N) comment stripping when one closing delimiter (`--!>` or `-->`) is absent.
  const t1 = performance.now();
  assert.equal(sanitizeDraftHtml("<!---->".repeat(7000) + "<p>ok</p>", window.DOMParser), "<p>ok</p>");
  assert.equal(sanitizeDraftHtml("<!----!>".repeat(6144) + "<p>ok</p>", window.DOMParser), "<p>ok</p>");
  assert.ok(performance.now() - t1 < 50, "49 KiB comment floods must finish in < 50 ms");

  // O(N) unclosed <img> backtracking guards in draftImageIds / extractPastedImages / draftPreview.
  const t2 = performance.now();
  assert.deepEqual(draftImageIds('<img data-glpi-rt-img="0123456789abcdef" '.repeat(800)), []);
  await extractPastedImages("<img src=data:a ".repeat(400));
  draftPreview("<img ".repeat(5000));
  assert.ok(performance.now() - t2 < 50, "unclosed <img> floods must finish in < 50 ms");
});

test("Pass 3: drafts pre-check MAX_HTML, hide Hand off on blank form, preserve watched iframe, prune localStorage, and clean old draft on continueWith", async () => {
  const { MAX_HTML } = await import("../src/drafts.ts");
  const { document } = page();
  const sent: any[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: DraftClient = {
    conn: "c-me",
    user: { id: 1 },
    send: (m) => (sent.push(m), sent.length),
    on: (t, h) => (handlers.set(t, [...(handlers.get(t) ?? []), h]), () => {}),
  };
  const emit = (t: string, m: any) => (handlers.get(t) ?? []).forEach((h) => h(m));
  const storage = fakeStorage();

  // 1. localStorage prunes expired and oldest keys above cap (25) and recovers from QuotaExceededError even with < 12 keys.
  for (let i = 0; i < 30; i++) {
    saveLocalDraft(`Ticket:${i + 1}`, "followup", { html: `<p>d${i}</p>`, private: false, meta: {} }, storage, 10_000 + i * 1000, 1);
  }
  assert.ok(storage.length <= 25, `localStorage keys must be capped at <= 25 (got ${storage.length})`);

  const quotaMap = new Map<string, string>();
  const quotaStorage: Storage = {
    get length() {
      return quotaMap.size;
    },
    clear: () => quotaMap.clear(),
    getItem: (k: string) => quotaMap.get(k) ?? null,
    key: (i: number) => [...quotaMap.keys()][i] ?? null,
    removeItem: (k: string) => {
      quotaMap.delete(k);
    },
    setItem: (k: string, v: string) => {
      if (!quotaMap.has(k) && quotaMap.size >= 3) throw new Error("QuotaExceededError");
      quotaMap.set(k, String(v));
    },
  };
  saveLocalDraft("Ticket:1", "followup", { html: "<p>old1</p>", private: false, meta: {} }, quotaStorage, 1_000, 1);
  saveLocalDraft("Ticket:2", "followup", { html: "<p>old2</p>", private: false, meta: {} }, quotaStorage, 2_000, 1);
  saveLocalDraft("Ticket:3", "followup", { html: "<p>old3</p>", private: false, meta: {} }, quotaStorage, 3_000, 1);
  const recovered = saveLocalDraft("Ticket:4", "followup", { html: "<p>new4</p>", private: false, meta: {} }, quotaStorage, 4_000, 1);
  assert.equal(recovered, true, "QuotaExceededError with only 3 draft keys must evict oldest keys and succeed");
  assert.equal(loadLocalDraft("Ticket:4", "followup", quotaStorage, 4_500, 1)?.html, "<p>new4</p>");
  assert.equal(loadLocalDraft("Ticket:1", "followup", quotaStorage, 4_500, 1), null, "oldest draft evicted on quota pressure");

  const drafts = new SharedDrafts(document, client, "Ticket:99", "en", { storage, now: () => 50_000 });
  const block = document.createElement("div");
  block.id = "new-ITILFollowup-block";
  block.innerHTML = `<div class="card-body"><form><textarea name="content" id="c_p3"></textarea></form></div>`;
  document.body.append(block);

  let htmlContent = "";
  let onCb: (() => void) | null = null;
  (globalThis as any).tinymce = {
    get: (id: string) =>
      id === "c_p3"
        ? {
            initialized: true,
            getContent: () => htmlContent,
            setContent(v: string) {
              htmlContent = v;
              onCb?.();
            },
            on(_ev: string, fn: () => void) {
              onCb = fn;
            },
          }
        : null,
  };

  // 2. Opening a blank form must NOT render "Hand off" until a draft exists on the server.
  block.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  const handOffBlank = [...block.querySelectorAll("button")].find((b) => b.textContent === "Hand off");
  assert.equal(handOffBlank, undefined, "blank newly opened block must not show Hand off button");

  // 3. Oversized HTML (> MAX_HTML) must NOT upload pasted images or send oversized draft frame.
  const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  htmlContent = `<p>${"a".repeat(MAX_HTML + 100)}</p><img src="data:image/png;base64,${tinyPng}">`;
  await (drafts as any).share();
  assert.equal(sent.filter((m) => m.t === "draft_image_put" || m.t === "draft").length, 0, "oversized draft must not upload images or send draft");
  assert.ok(block.querySelector(".glpi-rt-draft-note")?.textContent?.includes("too large"), "oversized draft displays tooLarge note");

  // Shrinking back under MAX_HTML clears tooLarge note and shares cleanly.
  htmlContent = "<p>ok now</p>";
  await (drafts as any).share();
  assert.equal(sent.filter((m) => m.t === "draft").length, 1, "valid draft sent after shrinking");
  assert.equal(block.querySelector(".glpi-rt-draft-note"), null, "tooLarge note cleared once back under MAX_HTML");

  // 4. Taking over a DIFFERENT draftId in the same block must end the old draft on server first.
  const oldDraftId = sent.find((m) => m.t === "draft").draft_id;
  emit("draft", {
    room: "Ticket:99",
    kind: "followup",
    draft_id: "other-draft",
    draft: { html: "<p>taken</p>", writer: { id: 1, name: "Me", conn: "c-me", since: 1 }, private: false, updated: 1, rev: 1 },
  });
  await tick();
  assert.ok(
    sent.some((m) => m.t === "draft_end" && m.draft_id === oldDraftId),
    "continueWith for a different draftId in the same block must send draft_end for old draft",
  );

  // 5. Watched draft iframe is preserved in place across repeated decorate() calls (presence updates).
  emit("draft_info", { room: "Ticket:99", kind: "task", draft_id: "d-watch", writer: { id: 2, name: "Bob", conn: "c-bob", since: 1 }, private: false, updated: 1, away: false, rev: 1 });
  const card = document.createElement("div");
  document.body.append(card);
  drafts.decorate(card, drafts.info("task", "d-watch")!);
  [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("Join"))!.click();
  drafts.decorate(card, drafts.info("task", "d-watch")!);
  const wrap1 = card.querySelector(".glpi-rt-draft-view");
  const frame1 = card.querySelector("iframe");
  assert.ok(wrap1 && frame1);
  // Second decorate() (simulating a presence refresh) must keep the exact same .glpi-rt-draft-view & iframe without detaching.
  drafts.decorate(card, drafts.info("task", "d-watch")!);
  assert.equal(card.querySelector(".glpi-rt-draft-view"), wrap1, "watched draft view wrapper must stay attached across presence updates");
  assert.equal(card.querySelector("iframe"), frame1, "watched iframe must not be detached/reloaded");

  // 6. Local draft restore must strip unresolved <img data-glpi-rt-img="..."> placeholders.
  saveLocalDraft("Ticket:99", "solution", { html: '<p>Hi <img data-glpi-rt-img="0123456789abcdef" alt="image"></p>', private: false, meta: {} }, storage, 49_000, 1);
  const solBlock = document.createElement("div");
  solBlock.id = "new-ITILSolution-block";
  solBlock.innerHTML = `<div class="card-body"><form><textarea name="content" id="c_sol"></textarea></form></div>`;
  document.body.append(solBlock);
  let restoredHtml = "";
  (globalThis as any).tinymce = {
    get: (id: string) => (id === "c_sol" ? { initialized: true, getContent: () => restoredHtml, setContent: (v: string) => (restoredHtml = v), on() {} } : null),
  };
  solBlock.dispatchEvent(event("shown.bs.collapse", {}, { bubbles: true }));
  await tick();
  [...solBlock.querySelectorAll("button")].find((b) => b.textContent === "Restore")!.click();
  await tick();
  assert.ok(!restoredHtml.includes("data-glpi-rt-img") && restoredHtml.includes("[image]"), `local restore must replace unresolved placeholders with [image]: ${restoredHtml}`);
});

test("sanitizeDraftHtml preserves valid GLPI @mention attributes on <span> and strips invalid or misused ones", async () => {
  const { sanitizeDraftHtml } = await import("../src/drafts.ts");
  const { window } = page("<!doctype html><html><body></body></html>");
  const html =
    `<p>Hi <span class="mention" data-user-mention="true" data-user-id="42">@Bob</span>` +
    ` <span data-user-mention="false" data-user-id="0">@Zero</span>` +
    ` <span data-user-mention="true" data-user-id="abc">@BadId</span>` +
    ` <a href="https://example.com" data-user-mention="true" data-user-id="7">@WrongTag</a></p>`;
  const clean = sanitizeDraftHtml(html, window.DOMParser);
  assert.ok(
    clean.includes('data-user-mention="true"') && clean.includes('data-user-id="42"'),
    `valid GLPI @mention attributes on <span> must survive sanitization: ${clean}`,
  );
  assert.ok(!clean.includes('data-user-mention="false"'), `non-true data-user-mention must be stripped: ${clean}`);
  assert.ok(!clean.includes('data-user-id="0"'), `zero data-user-id must be stripped: ${clean}`);
  assert.ok(!clean.includes('data-user-id="abc"'), `non-numeric data-user-id must be stripped: ${clean}`);
  assert.ok(!clean.includes('data-user-id="7"'), `mention attributes on non-<span> must be stripped: ${clean}`);
});
