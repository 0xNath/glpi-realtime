import assert from "node:assert/strict";
import { test } from "node:test";

import { Toasts } from "../src/notifications.ts";
import { UpdatesBanner } from "../src/updates.ts";
import { page } from "./dom.ts";

// The banner saying someone changed the item, and the self-service toasts, in a DOM
// without a browser.

const BOB = { id: 2, name: "Bob" };

function itemPage(lang = "en") {
  return page(`<!doctype html><html lang="${lang}"><head></head><body><div id="itil-object-container"><div id="first"></div></div></body></html>`).document;
}

test("banner: who changed what, accumulated, with Refresh; dismissed until the next change", () => {
  const document = itemPage();
  let reloads = 0;
  const banner = new UpdatesBanner(document, () => reloads++);
  const bar = () => document.getElementById("glpi-rt-updates-Ticket-5");
  const text = () => bar()?.querySelector(".glpi-rt-updates-text")?.textContent;

  banner.add("Ticket:5", { kind: "item.update", fields: ["status"], by: BOB }, 1);
  assert.equal(bar()?.hidden, false);
  assert.equal(bar()?.parentElement?.firstElementChild === bar(), true, "on top of the item");
  assert.equal(text(), "Bob changed the status");
  banner.add("Ticket:5", { kind: "followup.add", by: BOB }, 1);
  assert.match(text() ?? "", /^Bob added a followup \(\+1 more change\)$/);

  bar()!.querySelector<HTMLElement>(".glpi-rt-refresh")!.click();
  assert.equal(reloads, 1);
  bar()!.querySelector<HTMLElement>(".glpi-rt-dismiss")!.click();
  assert.equal(bar()?.hidden, true);
  banner.add("Ticket:5", { kind: "item.update", fields: ["priority"], by: { id: 0, name: "" } }, 1);
  assert.equal(text(), "GLPI changed the priority", "the dismissed changes are not counted again");
});

test("banner: our own change from another tab says 'You'; one per item", () => {
  const document = itemPage("fr");
  const banner = new UpdatesBanner(document, () => {});
  banner.add("Ticket:5", { kind: "item.update", fields: ["status"], by: { id: 1, name: "Me" } }, 1);
  banner.add("Change:9", { kind: "item.update", fields: ["status"], by: BOB }, 1);
  assert.match(document.getElementById("glpi-rt-updates-Ticket-5")?.textContent ?? "", /^Vous /);
  assert.equal(document.querySelectorAll(".glpi-rt-updates").length, 2);
});

test("banner: access lost says so, cannot be dismissed, and further changes do not hide it", () => {
  const document = itemPage();
  const banner = new UpdatesBanner(document, () => {});
  banner.lost("Ticket:5");
  const bar = document.getElementById("glpi-rt-updates-Ticket-5")!;
  assert.equal(bar.classList.contains("is-lost"), true);
  assert.equal(bar.querySelector(".glpi-rt-updates-text")?.textContent, "You no longer have access to this ticket.");
  assert.equal(bar.querySelector<HTMLElement>(".glpi-rt-dismiss")?.hidden, true);
  banner.add("Ticket:5", { kind: "item.update", fields: ["status"], by: BOB }, 1);
  assert.equal(bar.querySelector(".glpi-rt-updates-text")?.textContent, "You no longer have access to this ticket.");
});

test("banner: resync says the item may be out of date, unless changes are already listed", () => {
  const document = itemPage("fr");
  let reloads = 0;
  const banner = new UpdatesBanner(document, () => reloads++);
  banner.stale("Problem:3");
  const bar = document.getElementById("glpi-rt-updates-Problem-3")!;
  assert.equal(bar.hidden, false);
  assert.equal(bar.querySelector(".glpi-rt-updates-text")?.textContent, "Le temps réel a été interrompu : ce problème a peut-être changé.");
  bar.querySelector<HTMLElement>(".glpi-rt-refresh")!.click();
  assert.equal(reloads, 1);

  banner.add("Ticket:5", { kind: "followup.add", by: BOB }, 1);
  banner.stale("Ticket:5");
  const text = document.getElementById("glpi-rt-updates-Ticket-5")?.querySelector(".glpi-rt-updates-text")?.textContent;
  assert.equal(text, "Bob a ajouté un suivi", "the changes already listed stay");

  banner.lost("Change:7");
  banner.stale("Change:7");
  assert.match(document.getElementById("glpi-rt-updates-Change-7")?.textContent ?? "", /plus accès/);
});

test("banner: no item container on the page, nothing drawn", () => {
  const { document } = page(`<!doctype html><html lang="en"><head></head><body></body></html>`);
  new UpdatesBanner(document, () => {}).add("Ticket:5", { kind: "item.update", by: BOB }, 1);
  assert.equal(document.querySelector(".glpi-rt-updates") === null, true);
});

test("toasts: one per alert, its text and link, closed by hand or after a while, never twice", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const document = itemPage();
  const toasts = new Toasts(document, "/glpi", 15_000);
  const n = { nid: "n1", kind: "commented", room: "Ticket:42", by: BOB, alert: true };
  toasts.show(n as any, 1);
  toasts.show(n as any, 1);
  const all = () => Array.from(document.querySelectorAll(".glpi-rt-toast"));
  assert.equal(all().length, 1, "the same notification once");
  assert.match(all()[0].querySelector(".toast-body")?.textContent ?? "", /Bob.*#42/);
  assert.equal(all()[0].querySelector("a")?.getAttribute("href"), "/glpi/front/ticket.form.php?id=42");

  toasts.show({ ...n, nid: "n2", room: "Ticket:43" } as any, 1);
  all()[1].querySelector<HTMLElement>(".btn-close")!.click();
  assert.equal(all().length, 1, "closed by hand");
  t.mock.timers.tick(15_000);
  assert.equal(all().length, 0, "gone after the delay");
});

test("toasts: the latest news of an item replaces its previous toast", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const document = itemPage();
  const toasts = new Toasts(document, "/glpi", 15_000);
  toasts.show({ nid: "a", kind: "commented", room: "Ticket:42", by: BOB, alert: true } as any, 1);
  toasts.show({ nid: "b", kind: "commented", room: "Ticket:43", by: BOB, alert: true } as any, 1);
  toasts.show({ nid: "c", kind: "status_changed", room: "Ticket:42", by: BOB, alert: true } as any, 1);
  const all = Array.from(document.querySelectorAll<HTMLElement>(".glpi-rt-toast"));
  assert.deepEqual(all.map((e) => [e.dataset.room, e.dataset.kind]), [["Ticket:43", "commented"], ["Ticket:42", "status_changed"]]);
});

test("toasts: no link for a room that is not an item", () => {
  const document = itemPage();
  new Toasts(document, "").show({ nid: "x", kind: "inbox", room: "", by: BOB, alert: true } as any, 1);
  assert.equal(document.querySelector(".glpi-rt-toast a") === null, true);
});

test("Pass 3: hovered toast dismisses on mouseleave after expiry, and seen Set is bounded", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const document = itemPage();
  const toasts = new Toasts(document, "/glpi", 5_000);
  toasts.show({ nid: "hover-1", kind: "commented", room: "Ticket:42", by: BOB, alert: true } as any, 1);
  const el = document.querySelector<HTMLElement>(".glpi-rt-toast")!;
  let hovered = true;
  (el as unknown as { matches: (sel: string) => boolean }).matches = (sel: string) => sel === ":hover" && hovered;

  // Delay elapses while user hovers -> stays visible.
  t.mock.timers.tick(5_000);
  assert.equal(el.isConnected, true, "kept while hovered");

  // Pointer leaves -> dismissed immediately!
  hovered = false;
  el.dispatchEvent(new (document.defaultView as any).Event("mouseleave"));
  assert.equal(el.isConnected, false, "dismissed once mouse leaves after expiry");

  // Seen set stays bounded (<= 500 entries).
  for (let i = 0; i < 600; i++) {
    toasts.show({ nid: `n-${i}`, kind: "commented", room: "Ticket:99", by: BOB, alert: true } as any, 1);
  }
  const seen = (toasts as unknown as { seen: Set<string> }).seen;
  assert.ok(seen.size <= 500, `seen Set bounded (got ${seen.size})`);
});
