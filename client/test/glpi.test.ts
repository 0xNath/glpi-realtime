import assert from "node:assert/strict";
import { test } from "node:test";

import { itemTarget, itilTarget } from "../src/editor.ts";
import { AnchorReporter, bellProblems, checkPage, listProblems, type Missing } from "../src/glpi.ts";
import { page } from "./dom.ts";

// What the client expects of GLPI's pages: reported only when the plugin's own markers
// prove the context, so that a page GLPI draws differently on purpose is never reported.

const doc = (body: string) => page(`<!doctype html><html><head></head><body>${body}</body></html>`).document;

const TAB = `<a data-bs-target="#tab-main" data-glpi-ajax-content="/ajax/common.tabs.php?id=5">Ticket</a>`;
const TIMELINE = `<div class="itil-timeline"><div class="timeline-item" data-itemtype="ITILFollowup" data-items-id="3"></div></div>`;

test("a ticket page as GLPI 11 and 12 draw it: nothing missing", () => {
  const d = doc(`<div id="itil-object-container"><span hidden data-glpi-realtime-room="Ticket:5"></span>
    ${TAB}<div class="tab-pane" id="tab-main">${TIMELINE}</div></div>`);
  assert.deepEqual(checkPage(d), []);
});

test("no marker of the plugin: nothing is expected (popups, other tabs, other pages)", () => {
  assert.deepEqual(checkPage(doc(`<div class="itil-timeline"><div class="timeline-item"></div></div>`)), []);
  assert.deepEqual(checkPage(doc("")), []);
});

test("an item's form without GLPI's title bar nor ITIL layout: presence has nowhere to go", () => {
  const d = doc(`<main><span hidden data-glpi-realtime-room="Computer:7"></span></main>`);
  assert.deepEqual(checkPage(d), [{ feature: "presence", missing: ["#navigationheader", "#itil-object-container"] }]);
});

test("assets have no timeline: none expected", () => {
  assert.deepEqual(checkPage(doc(`<div id="navigationheader"></div><span data-glpi-realtime-room="Computer:7"></span>`)), []);
});

test("a ticket's form without timeline, or one the live timeline cannot follow", () => {
  const room = `<div id="itil-object-container"><span data-glpi-realtime-room="Ticket:5"></span>`;
  const missing = (body: string) => checkPage(doc(room + body + "</div>")).find((m) => m.feature === "timeline")?.missing;
  assert.deepEqual(missing(""), [".itil-timeline"]);
  assert.deepEqual(missing(`<div class="tab-pane" id="tab-main">${TIMELINE}</div>`), [".tab-pane + a[data-glpi-ajax-content]"], "no link to reload its tab");
  assert.deepEqual(
    missing(`${TAB}<div class="tab-pane" id="tab-main"><div class="itil-timeline"><div class="timeline-item" data-id="3"></div></div></div>`),
    [".timeline-item[data-itemtype][data-items-id]"],
    "entries without their item",
  );
  assert.equal(missing(`${TAB}<div class="tab-pane" id="tab-main"><div class="itil-timeline"></div></div>`), undefined, "an empty timeline is fine");
});

test("lists: rows of tickets whose item cannot be read; other lists are not judged", () => {
  const rows = (html: string) => Array.from(doc(`<table class="search-results"><tbody>${html}</tbody></table>`).querySelectorAll("tr"));
  const tickets = rows(`<tr><td><a href="/front/ticket.form.php?id=5">A</a></td></tr>`);
  assert.deepEqual(listProblems(tickets, 0)?.feature, "list");
  assert.equal(listProblems(tickets, 1), null);
  assert.equal(listProblems(rows(`<tr><td><a href="/front/computer.form.php?id=5">PC</a></td></tr>`), 0), null);
  assert.equal(listProblems([], 0), null);
});

test("the bell: reported only when a GLPI header is there and it found no place in it", () => {
  assert.equal(bellProblems(doc(`<div class="page"><header><div></div></header></div>`), false)?.feature, "bell");
  assert.equal(bellProblems(doc(`<div class="page"><header><div></div></header></div>`), true), null);
  assert.equal(bellProblems(doc(`<div>a popup</div>`), false), null);
});

test("reported once per feature and tab; a failed report changes nothing", async () => {
  const sent: (Missing & { page: string })[] = [];
  let fail = false;
  const r = new AnchorReporter(async (m) => {
    sent.push(m);
    if (fail) throw new Error("offline");
  }, "/front/ticket.form.php");
  r.report([{ feature: "timeline", missing: [".itil-timeline"] }]);
  r.report({ feature: "timeline", missing: [".itil-timeline"] });
  fail = true;
  r.report({ feature: "bell", missing: ["x"] });
  r.report(null);
  await Promise.resolve();
  assert.deepEqual(sent.map((m) => [m.feature, m.page]), [["timeline", "/front/ticket.form.php"], ["bell", "/front/ticket.form.php"]]);
});

test("the fields form is the one holding the plugin's field, whatever GLPI names it", () => {
  const d = doc(`<form id="main-form"><input type="hidden" name="_glpi_rt_date_mod" value="x"><input name="name"></form>
    <button form="main-form" name="update">Save</button><form id="itil-form"></form>`);
  const t = itilTarget(d);
  assert.equal(t.form()?.getAttribute("id"), "main-form");
  assert.equal(t.outside().length, 1);
  assert.equal(t.contains(d.querySelector("input[name='name']")!), true);
  assert.equal(t.contains(d.querySelector("#itil-form")!), false);
  // Without the plugin's field (its hook did not reach the form): GLPI's id, as before.
  assert.equal(itilTarget(doc(`<form id="itil-form"></form>`)).form()?.getAttribute("id"), "itil-form");
});

test("other items: the marked form when it saves the item, else the form with its id", () => {
  const marked = doc(`<form id="f1"><input type="hidden" name="_glpi_rt_date_mod" value="x"><button name="update">Save</button></form>`);
  assert.equal(itemTarget(marked, "Computer:7").form()?.getAttribute("id"), "f1");
  const unmarked = doc(`<form id="f2"><input type="hidden" name="id" value="7"><button name="update">Save</button></form>`);
  assert.equal(itemTarget(unmarked, "Computer:7").form()?.getAttribute("id"), "f2");
});
