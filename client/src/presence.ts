import type { State } from "./client.ts";
import { own, register } from "./i18n.ts";
import type { Avatar, PresenceUser } from "./protocol.ts";

/**
 * The tab's real-time link for an item, shown in its presence bar even when nobody else
 * is there: live; connecting (first attempt); retrying (lost, trying again); offline
 * (GLPI must issue a new session: reload); unavailable (not followed for this item).
 */
export type LiveStatus = "live" | "connecting" | "retrying" | "offline" | "unavailable";

export function liveStatus(state: State, retrying: boolean, joined: boolean, forbidden: boolean): LiveStatus {
  if (forbidden) return "unavailable";
  if (state === "open") return joined ? "live" : "connecting";
  if (state === "revoked" || state === "stopped") return "offline";
  if (state === "waiting" || retrying) return "retrying";
  return "connecting";
}

export const MAX_AVATARS = 5;

/** Other people on the item: the current user's own tabs are not shown. */
export function others(users: PresenceUser[], selfId: number | undefined): PresenceUser[] {
  return users.filter((u) => u.id !== selfId);
}

export function initials(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // Code points, not UTF-16 units: 𠮷 (U+20BB7) is one letter of two units.
  const [first = ["?"], second] = words.map((w) => Array.from(w));
  const letters = second ? [first[0], second[0]] : first.slice(0, 2);
  return letters.join("").toUpperCase();
}

/** Stable color per user. */
export function hue(id: number): number {
  return (id * 137) % 360;
}

import { noun } from "./updates.ts";
import { itemtypeOf } from "./room.ts";
import { SEL } from "./glpi.ts";

interface Labels {
  also: string;
  more: (n: number) => string;
  active: string;
  inactive: string;
  refresh: string;
  editing: string;
  composing: {
    followup: string;
    task: string;
    solution: string;
    validation: string;
    document: string;
  };
  /** Next to the dot when nobody else is there. */
  status: Record<LiveStatus, string>;
  /** The dot's tooltip and accessible name. */
  statusTitle: Record<LiveStatus, string>;
}

const LABELS = register<Record<"fr" | "en", Labels>>("presence", {
  fr: {
    also: "Également sur % :",
    more: (n) => `et ${n} autre${n > 1 ? "s" : ""}`,
    active: "actif sur %",
    inactive: "inactif (onglet en arrière-plan ou inutilisé)",
    refresh: "Actualiser",
    editing: "modifie les champs",
    composing: {
      followup: "rédige un suivi…",
      task: "rédige une tâche…",
      solution: "rédige une solution…",
      validation: "prépare une demande de validation…",
      document: "ajoute un document…",
    },
    status: { live: "En direct", connecting: "Connexion…", retrying: "Hors ligne", offline: "Hors ligne", unavailable: "Pas de temps réel" },
    statusTitle: {
      live: "Connecté au temps réel : les modifications et les personnes présentes s'affichent ici en direct.",
      connecting: "Connexion au temps réel…",
      retrying: "Connexion au temps réel perdue, nouvelle tentative en cours. Rechargez la page pour voir les dernières modifications.",
      offline: "Déconnecté du temps réel. Rechargez la page pour vous reconnecter.",
      unavailable: "Le temps réel n'est pas disponible pour cet élément.",
    },
  },
  en: {
    also: "Also on %:",
    more: (n) => `and ${n} more`,
    active: "active on %",
    inactive: "inactive (tab in background or unused)",
    refresh: "Refresh",
    editing: "editing fields",
    composing: {
      followup: "writing a followup…",
      task: "writing a task…",
      solution: "writing a solution…",
      validation: "preparing an approval request…",
      document: "adding a document…",
    },
    status: { live: "Live", connecting: "Connecting…", retrying: "Offline", offline: "Offline", unavailable: "Not live" },
    statusTitle: {
      live: "Connected: changes and who is here show live.",
      connecting: "Connecting to the real-time server…",
      retrying: "Connection lost, trying again. Reload the page to see the latest changes.",
      offline: "Disconnected. Reload the page to connect again.",
      unavailable: "Real-time is not available for this item.",
    },
  },
});

/** Labels for an item type ("Également sur ce changement :"). */
export function labels(lang: string, itemtype = "Ticket"): Labels {
  const code = lang.slice(0, 2).toLowerCase() === "fr" ? "fr" : "en";
  const l = LABELS[code];
  const n = noun(itemtype, code).this;
  return { ...l, also: l.also.split("%").join(n), active: l.active.split("%").join(n) };
}

/** Activity label for a user's `composing` kind ("writing a followup…"), or null when idle. */
export function composingLabel(t: Labels, kind: string | undefined): string | null {
  if (!kind) return null;
  return own(t.composing, kind) ?? t.composing.followup;
}

/** Where to show the bar: GLPI's item title bar, else above the item. */
function anchor(doc: Document): { parent: Element; before: Node | null } | null {
  const header = doc.getElementById(SEL.titleBar);
  if (header) return { parent: header, before: null };
  const container = doc.getElementById(SEL.itilContainer);
  if (container) return { parent: container, before: container.firstChild };
  return null;
}

const SAFE_PATH = /^\/(?!\/)[A-Za-z0-9/._~?=&%+,:;@-]{0,511}$/;
const COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/** What to draw for a user: GLPI's picture or initials, else our own fallback. */
export function look(u: PresenceUser): { picture: string | null; text: string; bg: string; fg: string } {
  const a: Partial<Avatar> = u.avatar ?? {};
  const picture = a.picture && SAFE_PATH.test(a.picture) ? a.picture : null;
  return {
    picture,
    text: picture ? "" : a.initials || initials(u.name),
    bg: a.color && COLOR.test(a.color) ? a.color : `hsl(${hue(u.id)} 55% 42%)`,
    fg: a.fg && COLOR.test(a.fg) ? a.fg : "#ffffff",
  };
}

/**
 * GLPI's own user card on hover, as on the actors of a ticket: same HTML (GLPI 12.0.4+
 * and 13 serve it via GET /User/InfoCard/{id} without requiring reauthentication, while
 * GLPI 11 and 12.0.0–12.0.3 fall back to POST ajax/comments.php), same Bootstrap popover,
 * same 300 ms hide delay, kept open while the card itself is hovered. Unlike GLPI's
 * helper, the card opens below the avatar and is shifted to stay on screen instead of
 * jumping to the side.
 */
const cards = new Map<number, Promise<string>>();
let useLegacyComments = false;

/** @internal tests: resets the user card cache and endpoint fallback state. */
export function _resetCardCache(): void {
  cards.clear();
  useLegacyComments = false;
}

async function fetchCardHtml(id: number): Promise<string> {
  const $ = globalThis.jQuery;
  if (!$ || !Number.isInteger(id) || id <= 0) return "";
  const root: string = globalThis.CFG_GLPI?.root_doc ?? "";
  const legacy = async (): Promise<string> => {
    try {
      const html: unknown = await $.ajax({ url: `${root}/ajax/comments.php`, type: "POST", data: { itemtype: "User", value: id } });
      return typeof html === "string" ? html : "";
    } catch {
      return "";
    }
  };
  if (useLegacyComments) return legacy();
  try {
    const html: unknown = await $.ajax({ url: `${root}/User/InfoCard/${id}`, type: "GET" });
    if (typeof html === "string" && html) return html;
  } catch {
    // Fall back to ajax/comments.php (GLPI 11 has no /User/InfoCard route; GLPI 12.0.0–12.0.3 rejected it without reauth).
  }
  const fallback = await legacy();
  if (fallback) useLegacyComments = true;
  return fallback;
}

function cardHtml(id: number): Promise<string> {
  let p = cards.get(id);
  if (!p) {
    p = fetchCardHtml(id);
    cards.set(id, p);
    // Pictures and names can change: do not keep cards forever.
    setTimeout(() => cards.delete(id), 5 * 60_000);
  }
  return p;
}

function attachCard(el: HTMLElement, id: number): void {
  const Popover = globalThis.bootstrap?.Popover;
  if (!Popover) return;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let popover: BootstrapPopoverInstance | null = null;
  let boundTip: Element | null = null;
  const overCard = () => !!popover?.tip?.matches(":hover");
  const isActivePopover = () => {
    if (!popover) return false;
    return typeof Popover.getInstance === "function" ? Popover.getInstance(el) === popover : true;
  };
  const scheduleHide = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!el.isConnected || !isActivePopover()) return;
      if (overCard() || el.matches(":hover")) return scheduleHide();
      try {
        popover?.hide();
      } catch {
        /* already disposed */
      }
    }, 300);
  };
  const show = async () => {
    clearTimeout(hideTimer);
    const html = await cardHtml(id);
    if (!html || !el.isConnected || !el.matches(":hover, :focus")) return;
    if (!popover || !isActivePopover()) {
      popover = new Popover(el, {
        html: true,
        sanitize: false, // GLPI's own HTML, as in GLPI's helper
        content: html,
        trigger: "manual",
        placement: "bottom",
        container: "body",
        customClass: "glpi-rt-card",
        popperConfig: (config) => ({
          ...config,
          modifiers: [
            ...(config.modifiers ?? []),
            { name: "flip", options: { fallbackPlacements: ["top"], altBoundary: false, altAxis: false } },
            { name: "preventOverflow", options: { padding: 8 } },
          ],
        }),
      });
    }
    const active = popover;
    document.querySelectorAll(".popover").forEach((p) => p !== active.tip && p.classList.contains("glpi-rt-card") && p.remove());
    active.show();
    if (active.tip && active.tip !== boundTip) {
      boundTip?.removeEventListener("mouseleave", scheduleHide);
      boundTip = active.tip;
      active.tip.addEventListener("mouseleave", scheduleHide);
    }
  };
  el.tabIndex = 0;
  el.addEventListener("mouseenter", () => void show());
  el.addEventListener("focus", () => void show());
  el.addEventListener("mouseleave", scheduleHide);
  el.addEventListener("blur", scheduleHide);
}

function disposeCard(el: Element): void {
  const bs = globalThis.bootstrap;
  bs?.Popover?.getInstance?.(el)?.dispose?.();
}

function statusTooltip(doc: Document, status: LiveStatus, base: string): string {
  if (status !== "live") return base;
  const snap = doc.defaultView?.__glpiRealtimeDiagnostics?.snapshot();
  const rtt = snap?.avgRttMs ?? snap?.lastPingRttMs;
  if (typeof rtt !== "number" || !Number.isFinite(rtt) || rtt < 0) return base;
  const ms = `(${Math.round(rtt)} ms)`;
  const colon = base.indexOf(":");
  if (colon === -1) return `${base} ${ms}`;
  const prefix = base.slice(0, colon);
  const trimmed = prefix.trimEnd();
  return `${trimmed} ${ms}${prefix.slice(trimmed.length)}${base.slice(colon)}`;
}

function paint(doc: Document, el: HTMLElement, u: PresenceUser, status: string, t: Labels, isEditing: boolean): void {
  const l = look(u);
  const comp = composingLabel(t, u.composing);
  const isComposing = comp !== null;
  el.className = `glpi-rt-avatar ${u.active ? "is-active" : "is-inactive"}${isComposing ? " is-composing" : ""}${isEditing ? " is-editing" : ""}`;
  el.dataset.active = String(u.active);
  el.dataset.glpiAvatar = l.picture ? "picture" : "initials";
  el.style.backgroundImage = l.picture ? `url("${l.picture}")` : "";
  el.style.backgroundColor = l.picture ? "transparent" : l.bg;
  el.style.color = l.fg;
  el.textContent = l.text;

  const activities: string[] = [];
  if (isEditing) activities.push(t.editing);
  if (comp) activities.push(comp);
  if (activities.length > 0) {
    const activity = activities.join(", ");
    el.title = `${u.name} — ${activity}`;
    el.setAttribute("aria-label", `${u.name} — ${status} — ${activity}`);
    const badge = doc.createElement("span");
    badge.className = "glpi-rt-avatar-badge";
    badge.setAttribute("aria-hidden", "true");
    const i = doc.createElement("i");
    i.className = `ti ti-${isComposing ? "pencil" : "lock"}`;
    i.setAttribute("aria-hidden", "true");
    badge.appendChild(i);
    el.appendChild(badge);
  } else {
    el.removeAttribute("title");
    el.setAttribute("aria-label", `${u.name} — ${status}`);
  }
}

const lastUsers = new Map<string, PresenceUser[]>();
const lastStatus = new Map<string, LiveStatus>();
const lastSelfId = new Map<string, number | undefined>();
const lastLockHolder = new Map<string, number | null>();

/** The link's status for `room` changed: its bar shows it (people are shown only when live). */
export function setStatus(doc: Document, room: string, status: LiveStatus, selfId: number | undefined): void {
  if (selfId !== undefined) lastSelfId.set(room, selfId);
  if (lastStatus.get(room) === status && doc.getElementById(barId(room))) return;
  lastStatus.set(room, status);
  render(doc, room, lastUsers.get(room) ?? [], selfId);
}

/** Records who holds the fields lock on `room` so their avatar gets an editing badge. */
export function setLockHolder(doc: Document, room: string, holderId: number | null, selfId?: number): void {
  if (selfId !== undefined) lastSelfId.set(room, selfId);
  const prev = lastLockHolder.get(room) ?? null;
  if (prev === holderId) return;
  lastLockHolder.set(room, holderId);
  if (doc.getElementById(barId(room))) {
    render(doc, room, lastUsers.get(room) ?? [], selfId ?? lastSelfId.get(room));
  }
}

function barId(room: string): string {
  return `glpi-rt-presence-${room.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

/** Renders the presence bar of `room`: the link's status, then who else is there.
 *  Avatars are updated in place, so that an open user card is not destroyed by an
 *  unrelated change. */
export function render(doc: Document, room: string, users: PresenceUser[], selfId: number | undefined): void {
  lastUsers.set(room, users);
  if (selfId !== undefined) lastSelfId.set(room, selfId);
  const status = lastStatus.get(room) ?? "connecting";
  const id = barId(room);
  let bar = doc.getElementById(id);
  if (!bar) {
    const at = anchor(doc);
    if (!at) return;
    bar = doc.createElement("div");
    bar.id = id;
    bar.className = "glpi-rt-presence";
    bar.setAttribute("data-room", room);
    bar.setAttribute("aria-live", "polite");
    const dot = doc.createElement("span");
    dot.className = "glpi-rt-status";
    dot.setAttribute("role", "img");
    const refreshRtt = () => {
      const cur = (bar?.dataset.status as LiveStatus | undefined) ?? "connecting";
      if (cur !== "live") return;
      const curLabels = labels(doc.documentElement.lang || navigator.language || "en", itemtypeOf(room));
      const next = statusTooltip(doc, "live", curLabels.statusTitle.live);
      dot.title = next;
      dot.setAttribute("aria-label", next);
    };
    dot.addEventListener("mouseenter", refreshRtt);
    dot.addEventListener("focus", refreshRtt);
    const label = doc.createElement("span");
    label.className = "glpi-rt-label";
    const avatars = doc.createElement("span");
    avatars.className = "glpi-rt-avatars";
    bar.append(dot, label, avatars);
    at.parent.insertBefore(bar, at.before);
  }
  const label = bar.querySelector<HTMLElement>(".glpi-rt-label")!;
  const avatars = bar.querySelector<HTMLElement>(".glpi-rt-avatars")!;

  // Who else is here is only known while live.
  const list = status === "live" ? others(users, selfId) : [];
  bar.hidden = false;
  bar.dataset.status = status;
  const t = labels(doc.documentElement.lang || navigator.language || "en", itemtypeOf(room));
  const dot = bar.querySelector<HTMLElement>(".glpi-rt-status")!;
  dot.className = `glpi-rt-status is-${status}`;
  const title = statusTooltip(doc, status, t.statusTitle[status]);
  dot.title = title;
  dot.setAttribute("aria-label", title);
  label.textContent = list.length ? t.also : t.status[status];

  let reloadBtn = bar.querySelector<HTMLButtonElement>(".glpi-rt-presence-reload");
  if (status === "offline" || status === "retrying") {
    if (!reloadBtn) {
      reloadBtn = doc.createElement("button");
      reloadBtn.type = "button";
      reloadBtn.className = "glpi-rt-presence-reload";
      reloadBtn.addEventListener("click", () => doc.defaultView?.location.reload());
      bar.appendChild(reloadBtn);
    }
    reloadBtn.textContent = t.refresh;
  } else {
    reloadBtn?.remove();
  }

  const lockHolder = lastLockHolder.get(room) ?? null;
  const shown = list.slice(0, MAX_AVATARS);
  const existing = new Map<string, HTMLElement>();
  avatars.querySelectorAll<HTMLElement>(".glpi-rt-avatar[data-uid]").forEach((el) => existing.set(el.dataset.uid!, el));
  let prev: Element | null = null;
  for (const u of shown) {
    let el = existing.get(String(u.id));
    existing.delete(String(u.id));
    if (!el) {
      el = doc.createElement("span");
      el.dataset.uid = String(u.id);
      attachCard(el, u.id);
    }
    paint(doc, el, u, u.active ? t.active : t.inactive, t, lockHolder !== null && u.id === lockHolder);
    // (Re)ordered by arrival, moving only what is out of place: a moved element loses
    // :hover until the pointer moves again, and its user card would not open.
    const want: Element | null = prev ? prev.nextElementSibling : avatars.firstElementChild;
    if (want !== el) avatars.insertBefore(el, want);
    prev = el;
  }
  for (const el of existing.values()) {
    disposeCard(el);
    el.remove();
  }

  avatars.querySelector(".glpi-rt-more")?.remove();
  const hiddenCount = list.length - MAX_AVATARS;
  if (hiddenCount > 0) {
    const more = doc.createElement("span");
    more.className = "glpi-rt-avatar glpi-rt-more";
    more.textContent = `+${hiddenCount}`;
    more.title = list.slice(MAX_AVATARS).map((u) => u.name).join(", ");
    more.setAttribute("aria-label", t.more(hiddenCount));
    avatars.appendChild(more);
  }
}
