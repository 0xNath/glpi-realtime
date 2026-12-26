import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { type EditorClient, FieldsEditor, IDLE_MS, itemTarget } from "../src/editor.ts";
import { render as renderPresence, setStatus as setPresenceStatus } from "../src/presence.ts";
import type { Holder } from "../src/protocol.ts";
import { event, page } from "./dom.ts";

// The single editor of an item's fields, in a DOM without a browser: what is intercepted,
// disabled, shown, and asked of the server. The lock's keepalive runs on mocked timers.

const ROOM = "Ticket:5";
const ME = { conn: "c-me", id: 1, name: "Me" };
const BOB = { conn: "c-bob", id: 2, name: "Bob" };

function holder(who: typeof ME, extra: Partial<Holder> = {}): Holder {
  return { conn: who.conn, id: who.id, name: who.name, since: Math.floor(Date.now() / 1000), ...extra } as Holder;
}

/** A ticket page: GLPI's fields form and a Save button outside it. */
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div id="tab">
    <form id="itil-form">
      <input name="name" value="Printer"><select name="urgency"><option>3</option></select>
      <input name="itilcategories_id" disabled><input type="hidden" name="id" value="5">
    </form>
    <button form="itil-form" name="update" type="submit">Save</button></div></body></html>`);
  const sent: { t: string; force?: boolean }[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: EditorClient = {
    conn: ME.conn,
    user: { id: ME.id },
    lockTtl: 30,
    lock: (room, force) => {
      if (room === ROOM) sent.push(force ? { t: "lock", force } : { t: "lock" });
    },
    unlock: (room) => {
      if (room === ROOM) sent.push({ t: "unlock" });
    },
    lockOf: () => null,
    on: (type, h) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  const emit = (type: string, m: any) => (handlers.get(type) ?? []).forEach((h) => h(m));
  const editor = new FieldsEditor(document, client, ROOM, "en");
  const $ = <T extends Element = HTMLInputElement>(sel: string) => document.querySelector(sel) as T;
  const bar = () => document.querySelector<HTMLElement>(".glpi-rt-editor")!;
  const fire = (sel: string, type: string) => {
    const e = event(type, {}, { bubbles: true, cancelable: true });
    $(sel).dispatchEvent(e);
    return e;
  };
  return { document, client, editor, sent, emit, $, bar, fire };
}

test("an edit asks for the lock; nothing is blocked while the fields are free", (t) => {
  const { sent, fire, bar, editor } = setup(t);
  assert.equal(fire("input[name=name]", "focusin").defaultPrevented, false);
  assert.deepEqual(sent, [{ t: "lock" }], "asked on the first intent");
  fire("input[name=name]", "input");
  assert.equal(editor.state.dirty, true, "typing makes the form dirty");
  assert.equal(bar().hidden, true, "no bar while free");
});

test("someone else edits: fields and Save disabled, the bar names them; an edit is refused", (t) => {
  const { document, sent, emit, $, bar, fire } = setup(t);
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.equal($("input[name=name]").disabled, true);
  assert.equal($<HTMLSelectElement>("select[name=urgency]").disabled, true);
  assert.equal($<HTMLButtonElement>("button[form=itil-form]").disabled, true, "Save outside the form too");
  assert.equal($("input[name=id]").disabled, false, "hidden fields untouched (they are sent)");
  assert.equal(document.body.classList.contains("glpi-rt-fields-locked"), true);
  assert.equal(bar().hidden, false);
  assert.match(bar().textContent ?? "", /^Bob has been editing the fields of this ticket for a moment\.$/);
  const e = fire("input[name=name]", "keydown");
  assert.equal(e.defaultPrevented, true, "the keystroke is refused");
  assert.equal(sent.length, 0, "and no lock asked");
});

test("released: exactly what was disabled is enabled again", (t) => {
  const { emit, $, bar, document } = setup(t);
  emit("lock", { room: ROOM, holder: holder(BOB) });
  emit("lock", { room: ROOM, holder: null });
  assert.equal($("input[name=name]").disabled, false);
  assert.equal($<HTMLButtonElement>("button[form=itil-form]").disabled, false);
  assert.equal($("input[name=itilcategories_id]").disabled, true, "GLPI's own disabled field stays so");
  assert.equal(bar().hidden, true);
  assert.equal(document.body.classList.contains("glpi-rt-fields-locked"), false);
});

test("an inactive holder can be taken over; one writing an answer cannot", (t) => {
  const { sent, emit, bar } = setup(t);
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.equal([...bar().querySelectorAll("button")].some((b) => b.textContent === "Take over"), false, "not while Bob is active");
  emit("presence", { room: ROOM, users: [{ id: BOB.id, name: BOB.name, active: false }] });
  const take = [...bar().querySelectorAll("button")].find((b) => b.textContent === "Take over");
  assert.ok(take !== undefined, "offered once Bob is inactive");
  take!.click();
  assert.deepEqual(sent.at(-1), { t: "lock", force: true });

  emit("lock", { room: ROOM, holder: holder(BOB, { reason: "solution" }) });
  assert.match(bar().textContent ?? "", /is adding a solution/);
  assert.equal([...bar().querySelectorAll("button")].some((b) => b.textContent === "Take over"), false, "never under a solution being written");
});

test("someone else changed the item: refresh before editing", (t) => {
  const { emit, bar, $ } = setup(t);
  emit("event", { room: ROOM, kind: "item.update", by: { id: BOB.id, name: BOB.name } });
  assert.match(bar().textContent ?? "", /^Bob changed this ticket\. Refresh before editing its fields\.Refresh$/);
  assert.equal($("input[name=name]").disabled, true, "stale values cannot be edited");
});

test("changed by someone else while we edit: a warning, our edit goes on", (t) => {
  const other = setup(t);
  other.emit("lock", { room: ROOM, holder: holder(ME) });
  other.emit("event", { room: ROOM, kind: "item.update", by: { id: BOB.id, name: BOB.name } });
  assert.match(other.bar().textContent ?? "", /changed this ticket while you were editing: check before saving/);
  assert.equal(other.$("input[name=name]").disabled, false, "our edit goes on");
});

test("our lock taken over: lost, said so", (t) => {
  const { emit, bar, fire } = setup(t);
  emit("lock", { room: ROOM, holder: holder(ME) });
  fire("input[name=name]", "input");
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.match(bar().textContent ?? "", /^Bob took over the fields\. Your unsaved changes can no longer be saved\./);
});

test("kept alive while editing, released when idle", (t) => {
  const { sent, emit, fire } = setup(t);
  fire("input[name=name]", "focusin");
  emit("lock", { room: ROOM, holder: holder(ME) });
  sent.length = 0;
  t.mock.timers.tick(10_000); // lockTtl / 3
  assert.deepEqual(sent, [{ t: "lock" }], "renewed while recently used");
  sent.length = 0;
  t.mock.timers.tick(IDLE_MS + 10_000);
  assert.ok(sent.some((m) => m.t === "unlock"), "released after a minute without input, not dirty, not focused there");
});

test("reconnected while editing: asks for the lock again", (t) => {
  const { sent, emit, fire } = setup(t);
  fire("input[name=name]", "input");
  sent.length = 0;
  emit("subscribed", { room: ROOM });
  assert.deepEqual(sent, [{ t: "lock" }]);
});

test("without the right to edit: never asks for the lock", (t) => {
  const { sent, emit, fire } = setup(t);
  emit("error", { code: "forbidden", message: "cannot edit this item" });
  fire("input[name=name]", "input");
  assert.deepEqual(sent, []);
});

test("other items: the form that saves this very item, and its Save button outside it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = page(`<!doctype html><html lang="en"><head></head><body>
    <form id="search"><input name="id" value="7"></form>
    <form id="other"><input name="id" value="8"><button name="update">Save</button></form>
    <form id="computer_form"><input name="id" value="7"><input name="name" value="PC"></form>
    <button form="computer_form" name="update" type="submit" id="save">Save</button></body></html>`);
  const sent: string[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: EditorClient = {
    conn: ME.conn, user: { id: ME.id }, lockTtl: 30,
    lock: () => void sent.push("lock"), unlock: () => void sent.push("unlock"), lockOf: () => null,
    on: (type, h) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  const target = itemTarget(document, "Computer:7");
  assert.equal(target.form(), null, "no Save button inside the form: not found that way");
  document.getElementById("computer_form")!.insertAdjacentHTML("beforeend", `<input type="submit" name="update">`);
  assert.equal(target.form()?.getAttribute("id"), "computer_form", "not the search form, not another item's");
  assert.deepEqual(target.outside().map((b) => b.getAttribute("id")), ["save"]);
  assert.equal(target.contains(document.querySelector("#computer_form input[name=name]")!), true);
  assert.equal(target.contains(document.getElementById("save")!), true, "its Save button outside the form");
  assert.equal(target.contains(document.querySelector("#other input")!), false);
  new FieldsEditor(document, client, "Computer:7", "en", target);
  // We asked for the lock and someone else got it at the same instant: the bar flashes.
  (handlers.get("lock") ?? []).forEach((h) => h({ id: 3, room: "Computer:7", holder: holder(BOB) }));
  assert.equal(document.querySelector(".glpi-rt-editor")?.classList.contains("is-flash"), true);
  assert.equal(document.querySelector<HTMLInputElement>("#computer_form input[name=name]")!.disabled, true);
});

test("a form whose id has quotes is still found", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { document } = page(`<!doctype html><html><head></head><body>
    <form id='we"ird'><input name="id" value="3"><button name="update">Save</button></form>
    <button form='we"ird' id="out">Save</button></body></html>`);
  const target = itemTarget(document, "Printer:3");
  assert.deepEqual(target.outside().map((b) => b.getAttribute("id")), ["out"]);
  assert.equal(itemTarget(document, "Printer:4").contains(document.getElementById("out")!), false, "another item: nothing");
});

test("stale and mine-stale name the specific fields changed (EN and FR), falling back when unknown", (t) => {
  const { emit, bar } = setup(t);
  emit("event", { room: ROOM, kind: "item.update", by: { id: BOB.id, name: "Alice" }, fields: ["status", "priority"] });
  assert.match(bar().textContent ?? "", /^Alice changed the status and the priority of this ticket\. Refresh before editing its fields\.Refresh$/);

  // French + mine-stale
  const { document } = page(`<!doctype html><html lang="fr"><head></head><body><div id="tab">
    <form id="itil-form"><input name="name" value="X"></form>
    <button form="itil-form" name="update" type="submit">Enregistrer</button></div></body></html>`);
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: EditorClient = {
    conn: ME.conn, user: { id: ME.id }, lockTtl: 30,
    lock() {}, unlock() {}, lockOf: () => null,
    on: (type, h) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  new FieldsEditor(document, client, ROOM, "fr");
  const emitFr = (type: string, m: any) => (handlers.get(type) ?? []).forEach((h) => h(m));
  emitFr("lock", { room: ROOM, holder: holder(ME) });
  emitFr("event", { room: ROOM, kind: "item.update", by: { id: BOB.id, name: "Alice" }, fields: ["status", "priority"] });
  assert.match(
    document.querySelector(".glpi-rt-editor")?.textContent ?? "",
    /^Alice a modifié le statut et la priorité de ce ticket pendant votre saisie : vérifiez avant d'enregistrer\.Actualiser$/,
  );
});

test("holding the fields lock shows a subtle bar with Release when clean and hint when dirty", (t) => {
  const { sent, emit, bar, fire } = setup(t);
  emit("lock", { room: ROOM, holder: holder(ME) });
  assert.equal(bar().hidden, false, "shown while holding the fields lock");
  assert.equal(bar().classList.contains("is-mine"), true);
  assert.match(bar().textContent ?? "", /You are editing the fields/);
  const release = bar().querySelector<HTMLButtonElement>(".glpi-rt-editor-release");
  assert.ok(release, "Release button shown when not dirty");
  assert.equal(release.textContent, "Release");
  release.click();
  assert.deepEqual(sent.at(-1), { t: "unlock" });

  // Once dirty, Release is hidden and tooltip explains how to release.
  fire("input[name=name]", "input");
  assert.equal(bar().querySelector(".glpi-rt-editor-release"), null, "no Release once dirty");
  assert.match(bar().getAttribute("title") ?? "", /Save or refresh/);

  // Lock held for a solution: no mine bar.
  emit("lock", { room: ROOM, holder: holder(ME, { reason: "solution" }) });
  assert.equal(bar().hidden, true);
  assert.equal(bar().classList.contains("is-mine"), false);
});

test("active holder in other mode explains takeover availability via tooltip", (t) => {
  const { emit, bar } = setup(t);
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.equal(bar().getAttribute("title"), "You will be able to take over once they become inactive.");
  emit("presence", { room: ROOM, users: [{ id: BOB.id, name: BOB.name, active: false }] });
  assert.equal(bar().getAttribute("title"), null, "tooltip cleared once Take over button is offered");
});

test("fields lock holder is reflected on the presence bar avatar", (t) => {
  const { document, emit } = setup(t);
  document.body.insertAdjacentHTML("afterbegin", `<div id="navigationheader"></div>`);
  setPresenceStatus(document, ROOM, "live", ME.id);
  renderPresence(document, ROOM, [{ id: ME.id, name: ME.name, since: 1, active: true }, { id: BOB.id, name: BOB.name, since: 2, active: true }], ME.id);
  emit("lock", { room: ROOM, holder: holder(BOB) });
  const bobAvatar = document.querySelector<HTMLElement>(`.glpi-rt-avatar[data-uid="${BOB.id}"]`)!;
  assert.equal(bobAvatar.classList.contains("is-editing"), true);
  assert.ok(bobAvatar.querySelector(".glpi-rt-avatar-badge .ti-lock"));
  assert.equal(bobAvatar.getAttribute("title"), "Bob — editing fields");
  emit("lock", { room: ROOM, holder: null });
  assert.equal(bobAvatar.classList.contains("is-editing"), false);
  assert.equal(bobAvatar.querySelector(".glpi-rt-avatar-badge"), null);
});

test("unrelated forbidden errors do not poison editor.state.forbidden, and subscribed resets it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { document } = page(`<!doctype html><html lang="en"><head></head><body><div id="tab">
    <form id="itil-form"><input name="name" value="Printer"></form>
    <button form="itil-form" name="update" type="submit">Save</button></div></body></html>`);
  let nextId = 10;
  const sent: number[] = [];
  const handlers = new Map<string, ((m: any) => void)[]>();
  const client: EditorClient = {
    conn: ME.conn,
    user: { id: ME.id },
    lockTtl: 30,
    lock: () => {
      const id = nextId++;
      sent.push(id);
      return id;
    },
    unlock: () => {},
    lockOf: () => null,
    on: (type, h) => (handlers.set(type, [...(handlers.get(type) ?? []), h]), () => {}),
  };
  const emit = (type: string, m: any) => (handlers.get(type) ?? []).forEach((h) => h(m));
  const editor = new FieldsEditor(document, client, ROOM, "en");

  // Error carrying another module's id (e.g., solution lock id=999) must NOT poison fields editor.
  emit("error", { id: 999, code: "forbidden", message: "cannot edit this item" });
  assert.equal(editor.state.forbidden, false, "foreign error id ignored");

  // Trigger a fields lock -> server refuses THAT exact id -> forbidden becomes true.
  document.querySelector("input[name=name]")!.dispatchEvent(event("focusin", {}, { bubbles: true, cancelable: true }));
  emit("error", { id: sent[0], code: "forbidden", message: "cannot edit this item" });
  assert.equal(editor.state.forbidden, true, "matching lock error sets forbidden");

  // Re-subscribing after rights are restored clears forbidden so edits request locks again.
  emit("subscribed", { room: ROOM });
  assert.equal(editor.state.forbidden, false, "subscribed resets forbidden");
});

test("FieldsEditor detects takeover across reconnect conn change, ignores fast self-reconnect replay, marks stale on resync, and resets on two-step replaced form", (t) => {
  const { document, client, emit, editor } = setup(t);
  // 1. We hold the lock on conn c-me; fast reconnect replays our own old conn before server reaps it.
  emit("lock", { room: ROOM, holder: holder(ME) });
  assert.equal(editor.state.mode(), "mine");
  client.conn = "c-me-fast";
  emit("lock", { room: ROOM, holder: holder(ME) });
  assert.notEqual(editor.state.mode(), "lost", "own previous conn replayed on fast reconnect is not a takeover");

  // Re-acquire on c-me-fast, make dirty, then reconnect to c-me-2 while Bob took over -> MUST be lost!
  emit("lock", { room: ROOM, holder: { ...holder(ME), conn: "c-me-fast" } });
  editor.state.dirty = true;
  client.conn = "c-me-2";
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.equal(editor.state.mode(), "lost", "takeover across reconnect conn change must be reported as lost");

  // 2. Two-step GLPI tab reload (removes old form -> attach sees null -> inserts new form -> attach resets stale/lost).
  const tab = document.getElementById("tab")!;
  document.getElementById("itil-form")!.remove();
  editor.attach();
  const newForm = document.createElement("form");
  newForm.id = "itil-form";
  newForm.innerHTML = `<input name="name" value="Fresh"><button name="update" type="submit">Save</button>`;
  tab.prepend(newForm);
  editor.attach();
  assert.equal(editor.state.lost, false, "two-step replaced form resets lost");
  assert.equal(editor.state.stale, false, "two-step replaced form resets stale");

  // 3. Server sends resync -> fields marked stale so user refreshes before overwriting missed changes.
  emit("lock", { room: ROOM, holder: null });
  emit("resync", {});
  assert.equal(editor.state.mode(), "stale", "resync marks fields stale");
});

test("Pass 3: presence arriving before lock (join or free ticket) must NOT show Take over for an active holder, and must show it for an inactive holder", (t) => {
  const { emit, bar } = setup(t);
  // Real server order on join: `presence` arrives while holder is still null, then `lock` arrives.
  emit("presence", { room: ROOM, users: [{ id: ME.id, name: ME.name, active: true }, { id: BOB.id, name: BOB.name, active: true }] });
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.equal(
    [...bar().querySelectorAll("button")].some((b) => b.textContent === "Take over"),
    false,
    "active Bob must NOT show Take over button when presence arrived before lock",
  );
  assert.equal(bar().getAttribute("title"), "You will be able to take over once they become inactive.");

  // Now Bob becomes inactive before lock arrives on a fresh room transition.
  emit("lock", { room: ROOM, holder: null });
  emit("presence", { room: ROOM, users: [{ id: ME.id, name: ME.name, active: true }, { id: BOB.id, name: BOB.name, active: false }] });
  emit("lock", { room: ROOM, holder: holder(BOB) });
  assert.equal(
    [...bar().querySelectorAll("button")].some((b) => b.textContent === "Take over"),
    true,
    "inactive Bob MUST show Take over button when presence arrived before lock",
  );
});
