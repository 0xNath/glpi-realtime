import assert from "node:assert/strict";
import { test } from "node:test";

import type { InboxItem, InboxList } from "../src/inbox.ts";
import { markRows, markTimeline } from "../src/unread.ts";
import { page } from "./dom.ts";

// What the user has not read: in the timeline, since their last visit; in lists, rows of
// items with unread notifications.

const entry = (type: string, id: number, action?: string) =>
  `<div class="timeline-item" data-itemtype="${type}" data-items-id="${id}"${action ? ` data-item-action="${action}"` : ""}><div class="row">${type} ${id}</div></div>`;

function itemPage(entries: string, unread: unknown, reversed = false) {
  const content = `<div class="timeline-item ITILContent" data-itemtype="Ticket" data-items-id="5"></div>`;
  const answer = `<div id="new-itilobject-form"></div>`;
  const timeline = reversed ? `${answer}${entries}${content}` : `${content}${entries}${answer}`;
  return page(`<!doctype html><html lang="en"><head></head><body>
    <span hidden data-glpi-realtime-unread='${JSON.stringify(unread)}'></span>
    <div class="itil-timeline">${timeline}</div></body></html>`).document;
}

const ids = (els: Element[]) => els.map((e) => `${e.getAttribute("data-itemtype")}:${e.getAttribute("data-items-id")}`);

test("timeline: entries added since the last visit are marked, the line above the first of them", () => {
  const doc = itemPage(entry("ITILFollowup", 1) + entry("TicketTask", 2) + entry("ITILFollowup", 3) + entry("Document_Item", 9), ["ITILFollowup:3", "TicketTask:2", "ITILFollowup:404"]);
  const marked = markTimeline(doc);
  assert.deepEqual(ids(marked), ["TicketTask:2", "ITILFollowup:3"], "in page order; an entry this page does not show is ignored");
  const line = doc.querySelector(".glpi-rt-unread-line")!;
  assert.equal(line.nextElementSibling?.getAttribute("data-items-id"), "2", "where the user stopped reading");
  assert.match(line.textContent ?? "", /New since your last visit/);
  assert.equal(markTimeline(doc).length, 0, "once per form displayed");
  assert.equal(doc.querySelectorAll(".glpi-rt-unread-line").length, 1);
});

test("timeline, newest first: the line below the new entries", () => {
  const doc = itemPage(entry("ITILFollowup", 3) + entry("TicketTask", 2) + entry("ITILFollowup", 1), ["ITILFollowup:3", "TicketTask:2"], true);
  markTimeline(doc);
  const line = doc.querySelector(".glpi-rt-unread-line")!;
  assert.equal(line.previousElementSibling?.getAttribute("data-items-id"), "2");
  assert.equal(line.nextElementSibling?.getAttribute("data-items-id"), "1");
});

test("timeline: approvals by their action; nothing listed or broken data: nothing drawn", () => {
  const doc = itemPage(entry("TicketValidation", 4, "validation-request") + entry("TicketValidation", 4, "validation-answer"), ["TicketValidation:4:validation-answer"]);
  assert.deepEqual(markTimeline(doc).map((e) => e.getAttribute("data-item-action")), ["validation-answer"]);
  assert.equal(markTimeline(itemPage(entry("ITILFollowup", 1), [])).length, 0);
  assert.equal(markTimeline(itemPage(entry("ITILFollowup", 1), { not: "a list" })).length, 0);
  const evil = itemPage(entry("ITILFollowup", 1), ['ITILFollowup"]:1', "ITILFollowup:1:x\"]"]);
  assert.equal(markTimeline(evil).length, 0, "keys are checked before reaching a selector");
  const garbled = page(`<!doctype html><html lang="en"><head></head><body>
    <span hidden data-glpi-realtime-unread='["ITILFollowup:1"'></span>
    <div class="itil-timeline">${entry("ITILFollowup", 1)}</div></body></html>`).document;
  assert.equal(markTimeline(garbled).length, 0, "attribute that is not JSON: nothing drawn, no exception");
  assert.equal(garbled.querySelectorAll(".glpi-rt-unread, .glpi-rt-unread-line").length, 0);
});

function listPage() {
  const row = (type: string, id: number) =>
    `<tr><td><input class="massive_action_checkbox" name="item[${type}][${id}]"></td><td data-searchopt-content-id="1"><a href="/front/ticket.form.php?id=${id}">T${id}</a></td></tr>`;
  return page(`<!doctype html><html lang="fr"><head></head><body><table class="search-results"><tbody>${row("Ticket", 1)}${row("Ticket", 2)}${row("Ticket", 3)}</tbody></table></body></html>`).document;
}

const it = (key: string, is_read: boolean): InboxItem =>
  ({ id: 1, key, event: "commented", channel: "direct", detail: null, is_read, actor: 7, date: "", ts: 0, queue: "mine" }) as InboxItem;

test("lists: rows of items with unread notifications, kept in step with the bell", () => {
  const doc = listPage();
  const list = (items: InboxItem[]) => ({ items }) as InboxList;
  assert.equal(markRows(doc, list([it("Ticket:1", false), it("Ticket:2", true), it("Ticket:1", true)])), 1);
  const rows = Array.from(doc.querySelectorAll("tbody tr"));
  assert.deepEqual(rows.map((r) => r.classList.contains("glpi-rt-row-unread")), [true, false, false]);
  assert.equal(rows[0].querySelector(".glpi-rt-row-dot")?.getAttribute("aria-label"), "Notifications non lues");
  markRows(doc, list([it("Ticket:1", false)]));
  assert.equal(doc.querySelectorAll(".glpi-rt-row-dot").length, 1, "one dot, however often the bell refreshes");
  markRows(doc, list([it("Ticket:1", true), it("Ticket:3", false)]));
  assert.deepEqual(rows.map((r) => r.classList.contains("glpi-rt-row-unread")), [false, false, true], "read: unmarked");
  assert.equal(rows[0].querySelector(".glpi-rt-row-dot") === null, true, "its dot goes");
});
