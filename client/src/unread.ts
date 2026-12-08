import { attachJumpPill, h, type JumpPillHandle } from "./dom.ts";
import { register } from "./i18n.ts";
import type { InboxList } from "./inbox.ts";
import { rowKey } from "./list.ts";
import { isReversed } from "./timeline.ts";
import { SEL } from "./glpi.ts";

/**
 * What the user has not read yet:
 * - in an item's timeline, the entries others added since their last visit (the plugin
 *   lists them in `data-glpi-realtime-unread`), with a line where they stopped reading;
 * - in lists, the rows of items with unread notifications in their bell.
 */

export const UNREAD_ATTR = "data-glpi-realtime-unread";

const TEXT = register("unread", {
  fr: {
    since: "Nouveau depuis votre dernière visite",
    row: "Notifications non lues",
    jumpOne: "1 nouveau message",
    jumpMany: (n: number) => `${n} nouveaux messages`,
  },
  en: {
    since: "New since your last visit",
    row: "Unread notifications",
    jumpOne: "1 new message",
    jumpMany: (n: number) => `${n} new messages`,
  },
});

function lang(doc: Document): "fr" | "en" {
  return (doc.documentElement.lang || "en").slice(0, 2).toLowerCase() === "fr" ? "fr" : "en";
}

/** "TicketValidation:2:validation-answer" → its timeline entry, if this page shows it. */
function entryOf(timeline: Element, key: string): Element | null {
  const [type, id, action] = key.split(":");
  if (!/^[A-Za-z_]+$/.test(type ?? "") || !/^[1-9][0-9]*$/.test(id ?? "") || (action !== undefined && !/^[a-z-]+$/.test(action))) return null;
  for (const el of Array.from(timeline.querySelectorAll(`:scope > ${SEL.timelineEntry}[data-itemtype="${type}"][data-items-id="${id}"]`))) {
    if (action === undefined || el.getAttribute("data-item-action") === action) return el;
  }
  return null;
}

const unreadPills = new WeakMap<Document, JumpPillHandle>();

/**
 * Marks the entries listed by the plugin and draws the line between what was read and
 * what is new (below the new ones when the timeline shows the newest first). Returns the
 * entries marked.
 */
export function markTimeline(doc: Document): Element[] {
  const source = doc.querySelector(`[${UNREAD_ATTR}]:not([data-done])`);
  const timeline = doc.querySelector(SEL.timeline);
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
  for (const el of marked) el.classList.add("glpi-rt-unread");
  // In page order: the first new one (oldest first) or the last one (newest first).
  marked.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const l = lang(doc);
  const t = TEXT[l];
  const reversed = isReversed(timeline);
  const line = h("div", { class: "glpi-rt-unread-line", role: "separator", text: t.since });
  if (reversed) marked[marked.length - 1]?.after(line);
  else marked[0]?.before(line);
  unreadPills.get(doc)?.dismiss();
  unreadPills.delete(doc);
  doc.querySelector(".glpi-rt-jump-unread")?.remove();
  const arrow = reversed ? "↑" : "↓";
  const jumpText = `${marked.length === 1 ? t.jumpOne : t.jumpMany(marked.length)} ${arrow}`;
  let handle: JumpPillHandle | null = null;
  handle = attachJumpPill(doc, line, "glpi-rt-jump-unread", jumpText, () => {
    if (handle && unreadPills.get(doc) === handle) unreadPills.delete(doc);
  });
  if (handle) unreadPills.set(doc, handle);
  return marked;
}

/** Rows of a GLPI list whose item has unread notifications: bold title and a dot. */
export function markRows(doc: Document, list: InboxList): number {
  const unread = new Set(list.items.filter((i) => !i.is_read).map((i) => i.key));
  let n = 0;
  for (const row of Array.from(doc.querySelectorAll(SEL.resultRows))) {
    const key = rowKey(row);
    const on = key !== null && unread.has(key);
    row.classList.toggle("glpi-rt-row-unread", on);
    const cell = row.querySelector(SEL.titleCell) ?? row.querySelector(SEL.formLink)?.closest("td");
    const dot = cell?.querySelector(":scope > .glpi-rt-row-dot");
    if (on && cell && !dot) cell.prepend(h("span", { class: "glpi-rt-row-dot", title: TEXT[lang(doc)].row, "aria-label": TEXT[lang(doc)].row, role: "img" }));
    if (!on) dot?.remove();
    if (on) n++;
  }
  return n;
}
