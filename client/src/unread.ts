import { h } from "./dom.ts";
import { register } from "./i18n.ts";
import type { InboxList } from "./inbox.ts";
import { rowKey } from "./list.ts";
import { isReversed } from "./timeline.ts";

/**
 * What the user has not read yet:
 * - in an item's timeline, the entries others added since their last visit (the plugin
 *   lists them in `data-glpi-realtime-unread`), with a line where they stopped reading;
 * - in lists, the rows of items with unread notifications in their bell.
 */

export const UNREAD_ATTR = "data-glpi-realtime-unread";

const TEXT = register("unread", {
  fr: { since: "Nouveau depuis votre dernière visite", row: "Notifications non lues" },
  en: { since: "New since your last visit", row: "Unread notifications" },
});

const STYLE = `
.itil-timeline .timeline-item.glpi-rt-unread > .row { box-shadow: inset 3px 0 0 var(--tblr-primary, #206bc4); border-radius: .25rem; }
.glpi-rt-unread-line { display:flex; align-items:center; gap:.5rem; margin:.25rem 0 .75rem; color:var(--tblr-primary, #206bc4); font-size:.8rem; font-weight:600; }
.glpi-rt-unread-line::before, .glpi-rt-unread-line::after { content:""; flex:1; border-top:1px solid currentColor; }
table.search-results tr.glpi-rt-row-unread td[data-searchopt-content-id='1'] a,
table.search-results tr.glpi-rt-row-unread td[data-searchopt-content-id='1'] { font-weight:700; }
.glpi-rt-row-dot { display:inline-block; width:.5rem; height:.5rem; border-radius:50%; margin-right:.35rem; vertical-align:middle;
  background:var(--tblr-primary, #206bc4); }
`;

function style(doc: Document): void {
  if (doc.getElementById("glpi-rt-unread-style")) return;
  doc.head.append(h("style", { id: "glpi-rt-unread-style", text: STYLE }));
}

function lang(doc: Document): "fr" | "en" {
  return (doc.documentElement.lang || "en").slice(0, 2).toLowerCase() === "fr" ? "fr" : "en";
}

/** "TicketValidation:2:validation-answer" → its timeline entry, if this page shows it. */
function entryOf(timeline: Element, key: string): Element | null {
  const [type, id, action] = key.split(":");
  if (!/^[A-Za-z_]+$/.test(type ?? "") || !/^[1-9][0-9]*$/.test(id ?? "") || (action !== undefined && !/^[a-z-]+$/.test(action))) return null;
  for (const el of Array.from(timeline.querySelectorAll(`:scope > .timeline-item[data-itemtype="${type}"][data-items-id="${id}"]`))) {
    if (action === undefined || el.getAttribute("data-item-action") === action) return el;
  }
  return null;
}

/**
 * Marks the entries listed by the plugin and draws the line between what was read and
 * what is new (below the new ones when the timeline shows the newest first). Returns the
 * entries marked.
 */
export function markTimeline(doc: Document): Element[] {
  const source = doc.querySelector(`[${UNREAD_ATTR}]:not([data-done])`);
  const timeline = doc.querySelector(".itil-timeline");
  if (!source || !timeline) return [];
  source.setAttribute("data-done", "1"); // once per form displayed
  let keys: unknown;
  try {
    keys = JSON.parse(source.getAttribute(UNREAD_ATTR) ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(keys)) return [];
  const marked = keys.map((k) => (typeof k === "string" ? entryOf(timeline, k) : null)).filter((e): e is Element => e !== null);
  if (marked.length === 0) return [];
  style(doc);
  for (const el of marked) el.classList.add("glpi-rt-unread");
  // In page order: the first new one (oldest first) or the last one (newest first).
  marked.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const line = h("div", { class: "glpi-rt-unread-line", role: "separator", text: TEXT[lang(doc)].since });
  if (isReversed(timeline)) marked[marked.length - 1]?.after(line);
  else marked[0]?.before(line);
  return marked;
}

/** Rows of a GLPI list whose item has unread notifications: bold title and a dot. */
export function markRows(doc: Document, list: InboxList): number {
  const unread = new Set(list.items.filter((i) => !i.is_read).map((i) => i.key));
  let n = 0;
  for (const row of Array.from(doc.querySelectorAll("table.search-results tbody tr"))) {
    const key = rowKey(row);
    const on = key !== null && unread.has(key);
    row.classList.toggle("glpi-rt-row-unread", on);
    const cell = row.querySelector("td[data-searchopt-content-id='1']") ?? row.querySelector("a[href*='.form.php']")?.closest("td");
    const dot = cell?.querySelector(":scope > .glpi-rt-row-dot");
    if (on && cell && !dot) cell.prepend(h("span", { class: "glpi-rt-row-dot", title: TEXT[lang(doc)].row, "aria-label": TEXT[lang(doc)].row, role: "img" }));
    if (!on) dot?.remove();
    if (on) n++;
  }
  if (n > 0) style(doc);
  return n;
}
