/**
 * Element builder. Text only: values from GLPI (titles, names) are never parsed as HTML.
 */
type Attrs = Record<string, string | number | boolean | undefined | ((ev: Event) => void)>;
type Child = Node | string | null | undefined | false;

export function h(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (k === "class") el.className = String(v);
    else if (k === "text") el.textContent = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

export function icon(name: string): HTMLElement {
  return h("i", { class: `ti ti-${name}`, "aria-hidden": "true" });
}

/** Same-origin relative links only (GLPI form URLs). */
export function safeHref(url: string): string | null {
  return /^\/(?!\/)[A-Za-z0-9/._~?=&%+-]*$/.test(url) ? url : null;
}

export interface JumpPillHandle {
  readonly button: HTMLButtonElement;
  setLabel(text: string): void;
  dismiss(): void;
}

function isOutsideViewport(el: Element, win: Window | null): boolean {
  if (typeof el.getBoundingClientRect !== "function") return false;
  const rect = el.getBoundingClientRect();
  // Unrendered elements or DOM shims without layout return an all-zero rect.
  if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.bottom === 0) return false;
  const vh = win?.innerHeight || 0;
  if (vh <= 0) return false;
  return rect.bottom <= 0 || rect.top >= vh;
}

/**
 * Attaches a compact floating pill button that appears only while `target` is outside
 * the viewport, scrolls smoothly to `target` on click, and removes itself once visible.
 */
export function attachJumpPill(
  doc: Document,
  target: Element,
  className: string,
  text: string,
  onDismiss?: () => void,
): JumpPillHandle | null {
  if (!doc.body) return null;
  const win = doc.defaultView;
  const button = doc.createElement("button");
  button.type = "button";
  button.className = `glpi-rt-jump-pill ${className}`;
  button.textContent = text;
  button.hidden = true;

  let stack = doc.body.querySelector<HTMLElement>(":scope > .glpi-rt-jump-stack");
  if (!stack) {
    stack = doc.createElement("div");
    stack.className = "glpi-rt-jump-stack";
    doc.body.appendChild(stack);
  }
  stack.appendChild(button);

  let dismissed = false;
  let observer: IntersectionObserver | null = null;
  let onScroll: (() => void) | null = null;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    observer?.disconnect();
    observer = null;
    if (onScroll) {
      win?.removeEventListener?.("scroll", onScroll);
      onScroll = null;
    }
    button.hidden = true;
    button.remove();
    if (stack && stack.childElementCount === 0) stack.remove();
    onDismiss?.();
  };

  button.addEventListener("click", () => {
    const reduced = !!win?.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (target.isConnected) target.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "center" });
    dismiss();
  });

  const IO = win?.IntersectionObserver ?? globalThis.IntersectionObserver;
  if (typeof IO === "function") {
    observer = new IO(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        if (!target.isConnected || entry.isIntersecting) dismiss();
        else button.hidden = false;
      },
      { threshold: 0.1 },
    );
    observer.observe(target);
  } else {
    if (!target.isConnected || !isOutsideViewport(target, win)) {
      dismiss();
      return null;
    }
    button.hidden = false;
    onScroll = () => {
      if (!target.isConnected || !isOutsideViewport(target, win)) dismiss();
    };
    win?.addEventListener?.("scroll", onScroll, { passive: true });
  }

  return {
    button,
    setLabel: (next: string) => {
      button.textContent = next;
    },
    dismiss,
  };
}
