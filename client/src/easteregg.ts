/**
 * Hidden easter-egg trigger wired into normal GLPI central-interface pages.
 *
 * Kept intentionally tiny so `realtime.js` stays lean — the 3D GLPI Tech Hub itself
 * lives in its own lazy-loaded page (`front/world.php` + `realtime-world.js`).
 *
 * Two secret ways to open the Tech Hub (central interface only):
 * - Konami Code: ↑ ↑ ↓ ↓ ← → ← → B A (ignored while typing in inputs/contentEditable)
 * - 7 rapid clicks (within 2.5 s) on the presence status dot
 */

export const KONAMI_SEQUENCE = [
  "arrowup",
  "arrowup",
  "arrowdown",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "arrowleft",
  "arrowright",
  "b",
  "a",
] as const;

export const DOT_CLICK_COUNT = 7;
export const DOT_CLICK_WINDOW_MS = 2_500;
export const DOT_SELECTOR = ".glpi-rt-dot, .glpi-rt-presence .glpi-rt-status";

export interface EasterEggOptions {
  doc: Document;
  win: Window;
  rootDoc: string;
  isCentral: () => boolean;
  now?: () => number;
  navigate?: (url: string) => void;
  delayMs?: number;
}

export function worldUrl(rootDoc: string): string {
  const base = rootDoc.replace(/\/+$/, "");
  return `${base}/plugins/realtime/front/world.php`;
}

function asElement(node: unknown): Element | null {
  if (!node || typeof node !== "object") return null;
  const n = node as { nodeType?: number; parentElement?: Element | null };
  if (n.nodeType === 1) return node as Element;
  if (n.nodeType === 3 && n.parentElement) return n.parentElement;
  return null;
}

/** True while focus or event target sits in an editable form field or rich editor. */
export function isEditableTarget(target: unknown): boolean {
  const el = asElement(target);
  if (!el) return false;
  const tag = (el.tagName || "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((el as HTMLElement).isContentEditable === true) return true;
  const ce = el.getAttribute?.("contenteditable");
  if (ce !== null && ce !== undefined && ce.toLowerCase() !== "false") return true;
  const ancestor = el.closest?.("[contenteditable]");
  if (ancestor) {
    const ace = ancestor.getAttribute?.("contenteditable");
    if (ace !== null && ace !== undefined && ace.toLowerCase() !== "false") return true;
  }
  return false;
}

function showPortalToast(doc: Document): void {
  if (!doc.body) return;
  doc.querySelector(".glpi-rt-portal-toast")?.remove();
  const toast = doc.createElement("div");
  toast.className = "glpi-rt-portal-toast";
  toast.setAttribute("role", "status");
  toast.setAttribute("aria-live", "polite");
  const isFr = (doc.documentElement?.lang || "").slice(0, 2).toLowerCase() === "fr";
  toast.textContent = isFr ? "GLPI Tech Hub — ouverture du portail 3D…" : "GLPI Tech Hub — opening 3D portal…";
  doc.body.appendChild(toast);
}

/** Installs Konami-code and 7-click presence-dot triggers; returns a teardown handle. */
export function installEasterEgg(opts: EasterEggOptions): () => void {
  const { doc, win, rootDoc, isCentral } = opts;
  const now = opts.now ?? (() => Date.now());
  const delayMs = opts.delayMs ?? 350;
  const navigate =
    opts.navigate ??
    ((url: string) => {
      if (typeof win.location?.assign === "function") {
        win.location.assign(url);
      } else if (win.location) {
        win.location.href = url;
      }
    });

  let konamiIndex = 0;
  let clicks: number[] = [];
  let triggered = false;
  let timer: number | null = null;

  const launch = () => {
    if (triggered || !isCentral()) return;
    triggered = true;
    const url = worldUrl(rootDoc);
    showPortalToast(doc);
    if (delayMs <= 0) {
      navigate(url);
    } else {
      timer = win.setTimeout(() => {
        timer = null;
        navigate(url);
      }, delayMs);
    }
  };

  const onKeyDown = (ev: Event) => {
    if (triggered || !isCentral()) return;
    const e = ev as KeyboardEvent;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isEditableTarget(e.target) || isEditableTarget(doc.activeElement)) {
      konamiIndex = 0;
      return;
    }
    const key = typeof e.key === "string" ? e.key.toLowerCase() : "";
    if (!key) return;
    if (key === KONAMI_SEQUENCE[konamiIndex]) {
      konamiIndex++;
      if (konamiIndex === KONAMI_SEQUENCE.length) {
        konamiIndex = 0;
        launch();
      }
    } else if (konamiIndex === 2 && key === KONAMI_SEQUENCE[0]) {
      konamiIndex = 2;
    } else {
      konamiIndex = key === KONAMI_SEQUENCE[0] ? 1 : 0;
    }
  };

  const onClick = (ev: Event) => {
    if (triggered || !isCentral()) return;
    const el = asElement(ev.target);
    if (!el || !el.closest?.(DOT_SELECTOR)) return;
    const t = now();
    clicks = clicks.filter((ts) => t - ts >= 0 && t - ts <= DOT_CLICK_WINDOW_MS);
    clicks.push(t);
    if (clicks.length >= DOT_CLICK_COUNT) {
      clicks = [];
      launch();
    }
  };

  doc.addEventListener("keydown", onKeyDown);
  doc.addEventListener("click", onClick);

  return () => {
    doc.removeEventListener("keydown", onKeyDown);
    doc.removeEventListener("click", onClick);
    if (timer !== null) {
      win.clearTimeout(timer);
      timer = null;
    }
  };
}
