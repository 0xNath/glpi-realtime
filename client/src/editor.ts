import { register } from "./i18n.ts";
import { h, icon } from "./dom.ts";
import type { Holder, PresenceUser, ServerMsg, ServerMsgOf } from "./protocol.ts";
import { formatFields, noun } from "./updates.ts";
import { setLockHolder } from "./presence.ts";
import { itemtypeOf } from "./room.ts";
import { MARK, SEL } from "./glpi.ts";

/**
 * Single editor of an item's fields (step 4). Tickets, changes and problems: the
 * right-hand fields panel (`form#itil-form`, its Save button) and the title/description
 * edit of the main item; the timeline (followups, tasks, solutions) stays free. Other items
 * (projects, assets...): their main form.
 *
 * - The first edit (focus, typing, a select2 opening) takes the lock; it is renewed while
 *   editing and released after a minute without input (if nothing is left unsaved). The
 *   page reload after Save, or closing the tab, releases it on the server.
 * - Others see the fields disabled and who edits; they may take over only when the
 *   editor's tab is inactive (the server checks).
 * - Once someone else changed the ticket, fields stay read-only until the page is
 *   refreshed: nobody saves values older than what is in GLPI.
 */

/** Events that change what the fields panel shows. */
const FIELD_EVENTS = /^(item\.(update|delete|restore|purge)|actor\.(add|update|delete))$/;

/** Without input for this long and nothing unsaved, the lock is released. */
export const IDLE_MS = 60_000;

export type Mode = "free" | "mine" | "mine-stale" | "other" | "stale" | "lost";

export class EditorState {
  holder: Holder | null = null;
  conn: string | null = null;
  selfId: number | undefined;
  /** Someone else changed the ticket since the page was loaded. */
  stale = false;
  staleBy = "";
  /** Unique field names changed by `item.update` events since load. */
  staleFields: string[] = [];
  /** Our lock was taken over. */
  lost = false;
  dirty = false;
  lastInput = 0;
  /** The server refused the lock (no update right): never take it, still respect others'. */
  forbidden = false;

  mine(): boolean {
    return !!this.holder && this.holder.conn === this.conn;
  }

  onLock(holder: Holder | null, nextConn: string | null = this.conn): void {
    const prevConn = this.conn;
    const wasEditingFields = this.mine() && this.dirty && !this.holder?.reason;
    this.conn = nextConn;
    // Ignore our own previous connection ID replayed during a fast reconnect before the
    // server reaps the old socket; a genuine takeover from another user/tab has a new conn.
    // Only enter permanent "lost" lockout when we actually had unsaved field edits.
    if (wasEditingFields && holder !== null && holder.conn !== this.conn && holder.conn !== prevConn) {
      this.lost = true;
    }
    this.holder = holder;
  }

  onEvent(kind: string, by: { id: number; name: string }, fields?: string[]): void {
    if (!FIELD_EVENTS.test(kind)) return;
    // Our own save from this tab reloads the page; anything else changed the values.
    if (this.mine() && by.id === this.selfId && by.id !== 0) return;
    this.stale = true;
    this.staleBy = by.name;
    if (kind === "item.update" && fields?.length) {
      for (const f of fields) {
        if (f && !this.staleFields.includes(f)) this.staleFields.push(f);
      }
    }
  }

  mode(): Mode {
    if (this.lost) return "lost";
    if (this.mine()) return this.stale ? "mine-stale" : "mine";
    if (this.holder) return "other";
    return this.stale ? "stale" : "free";
  }

  canEdit(): boolean {
    return ["free", "mine", "mine-stale"].includes(this.mode());
  }

  /** What to tell the server on each keepalive tick. */
  tick(now: number, focused: boolean): "renew" | "release" | null {
    // Held for a solution or a pending answer: the timeline renews and releases it.
    if (!this.mine() || this.holder?.reason) return null;
    return this.dirty || focused || now - this.lastInput < IDLE_MS ? "renew" : "release";
  }
}

const TEXT = register("editor", {
  fr: {
    other: (n: string, since: string, it: string) => `${n} modifie les champs de ${it} ${since}.`,
    solution: (n: string, it: string) => `${n} ajoute une solution : le statut de ${it} va changer, ses champs sont bloqués jusqu'à l'envoi.`,
    pending: (n: string, it: string) => `${n} met ${it} en attente : ses champs sont bloqués jusqu'à l'envoi.`,
    takeOver: "Prendre la main",
    takeOverHint: "Vous pourrez prendre la main dès que cette personne sera inactive.",
    mine: "Vous modifiez les champs",
    mineDirtyHint: "Enregistrez ou actualisez la page pour libérer les champs.",
    release: "Libérer",
    stale: (n: string, it: string) => `${n || "Quelqu'un"} a modifié ${it}. Actualisez avant de modifier ses champs.`,
    staleFields: (n: string, fields: string, it: string) => `${n || "Quelqu'un"} a modifié ${fields} de ${it}. Actualisez avant de modifier ses champs.`,
    mineStale: (n: string, it: string) => `${n || "Quelqu'un"} a modifié ${it} pendant votre saisie : vérifiez avant d'enregistrer.`,
    mineStaleFields: (n: string, fields: string, it: string) => `${n || "Quelqu'un"} a modifié ${fields} de ${it} pendant votre saisie : vérifiez avant d'enregistrer.`,
    lost: (n: string) => `${n} a pris la main sur les champs. Vos modifications non enregistrées ne peuvent plus être enregistrées.`,
    refresh: "Actualiser",
    since: (m: number) => (m < 1 ? "depuis un instant" : `depuis ${m} min`),
  },
  en: {
    other: (n: string, since: string, it: string) => `${n} has been editing the fields of ${it} ${since}.`,
    solution: (n: string, it: string) => `${n} is adding a solution: the status of ${it} will change, its fields are locked until it is sent.`,
    pending: (n: string, it: string) => `${n} is putting ${it} on hold: its fields are locked until it is sent.`,
    takeOver: "Take over",
    takeOverHint: "You will be able to take over once they become inactive.",
    mine: "You are editing the fields",
    mineDirtyHint: "Save or refresh the page to release the fields.",
    release: "Release",
    stale: (n: string, it: string) => `${n || "Someone"} changed ${it}. Refresh before editing its fields.`,
    staleFields: (n: string, fields: string, it: string) => `${n || "Someone"} changed ${fields} of ${it}. Refresh before editing its fields.`,
    mineStale: (n: string, it: string) => `${n || "Someone"} changed ${it} while you were editing: check before saving.`,
    mineStaleFields: (n: string, fields: string, it: string) => `${n || "Someone"} changed ${fields} of ${it} while you were editing: check before saving.`,
    lost: (n: string) => `${n} took over the fields. Your unsaved changes can no longer be saved.`,
    refresh: "Refresh",
    since: (m: number) => (m < 1 ? "for a moment" : `for ${m} min`),
  },
});

const CONTROLS = "input, select, textarea, [contenteditable=''], [contenteditable=true], .select2-selection, .edit-timeline-item";

/** The form whose fields have a single editor. */
export interface FormTarget {
  form(): HTMLFormElement | null;
  /** Its Save buttons outside the form (`form="…"` attribute). */
  outside(): Element[];
  /** Whether an element is one of the locked fields or buttons. */
  contains(el: Element): boolean;
}

/** The form holding the plugin's own field (ConcurrencyGuard, `post_item_form`): the item's form. */
function markedForm(doc: Document): HTMLFormElement | null {
  return doc.querySelector(MARK.dateMod)?.closest("form") ?? null;
}

/** Buttons outside a form that submit it (`form="…"`). Its `form.id` cannot be used:
 * GLPI's forms hold an input named "id", which hides it. */
function outsideOf(doc: Document, f: HTMLFormElement | null): Element[] {
  const name = f?.getAttribute("id");
  return name ? Array.from(doc.querySelectorAll(`button[form="${attr(name)}"]`)) : [];
}

/** Tickets, changes, problems: the fields panel, and the description's edit buttons. */
export function itilTarget(doc: Document): FormTarget {
  const form = () => markedForm(doc) ?? (doc.getElementById(SEL.itilForm) as HTMLFormElement | null);
  return {
    form,
    outside: () => outsideOf(doc, form()),
    contains: (el) => {
      const f = form();
      const name = f?.getAttribute("id");
      return (
        (!!f && f.contains(el)) ||
        (!!name && !!el.closest(`button[form="${attr(name)}"]`)) ||
        !!el.closest(`${SEL.itilContent} .timeline-item-buttons, ${SEL.itilContent} .edit-content`)
      );
    },
  };
}

/**
 * Other items: the form that saves this very item. The plugin's field marks it; else (the
 * plugin's hook did not reach that form) the form with the item's `id` and a Save button.
 */
export function itemTarget(doc: Document, room: string): FormTarget {
  const id = room.slice(room.lastIndexOf(":") + 1);
  const form = (): HTMLFormElement | null => {
    const marked = markedForm(doc);
    if (marked?.querySelector(SEL.saveButton)) return marked;
    return (
      Array.from(doc.querySelectorAll("form")).find((f) => {
        const field = f.querySelector<HTMLInputElement>(":scope input[name='id']");
        return field?.value === id && !!f.querySelector(SEL.saveButton);
      }) ?? null
    );
  };
  return {
    form,
    outside: () => outsideOf(doc, form()),
    contains: (el) => {
      const f = form();
      if (!f) return false;
      const name = f.getAttribute("id");
      return f.contains(el) || (!!name && !!el.closest(`button[form="${attr(name)}"]`));
    },
  };
}

/** A value inside a double-quoted attribute selector. */
function attr(v: string): string {
  return v.replace(/["\\]/g, "\\$&");
}

/** The form of a room: tickets, changes and problems have their own. */
export function targetFor(doc: Document, room: string): FormTarget {
  return ["Ticket", "Change", "Problem"].includes(itemtypeOf(room)) ? itilTarget(doc) : itemTarget(doc, room);
}

export interface EditorClient {
  conn: string | null;
  user: { id: number } | null;
  /** Lifetime of a lock on the server, seconds (from `hello`). */
  lockTtl: number;
  lock(room: string, force?: boolean): number | null | void;
  unlock(room: string): void;
  lockOf(room: string): Holder | null;
  presenceOf?(room: string): PresenceUser[] | null;
  on<K extends ServerMsg["t"]>(type: K, h: (msg: ServerMsgOf<K>) => void): () => void;
}

/** DOM side: intercepts edits, disables fields, shows who edits. */
export class FieldsEditor {
  readonly state = new EditorState();
  private readonly doc: Document;
  private readonly client: EditorClient;
  private readonly room: string;
  private readonly code: "fr" | "en";
  private readonly t: (typeof TEXT)["en"];
  /** "ce ticket", "this change"... */
  private readonly it: string;
  private readonly bar: HTMLElement;
  private lastUsers: PresenceUser[] | null = null;
  private holderActive = true;
  private disabled: HTMLElement[] = [];
  /** The form the bar and disabled fields belong to (GLPI may reload it). */
  private formEl: HTMLFormElement | null = null;
  /** Most recent non-null form attached, so two-step tab reloads (empty -> new form) still reset state. */
  private lastFormEl: HTMLFormElement | null = null;
  private readonly target: FormTarget;
  /** Request IDs of our own `fields` lock calls so unrelated `forbidden` errors do not poison edits. */
  private readonly pendingLockIds = new Set<number>();

  constructor(doc: Document, client: EditorClient, room: string, lang: string, target: FormTarget = targetFor(doc, room)) {
    this.doc = doc;
    this.target = target;
    this.client = client;
    this.room = room;
    this.code = lang.slice(0, 2).toLowerCase() === "fr" ? "fr" : "en";
    this.t = TEXT[this.code];
    this.it = noun(itemtypeOf(room), this.code).this;
    this.bar = h("div", { class: "glpi-rt-editor", role: "status", hidden: true });
    // The lock and presence state may have arrived before the form did.
    this.lastUsers = client.presenceOf?.(room) ?? null;
    this.state.conn = client.conn;
    this.state.onLock(client.lockOf(room));
    this.syncHolderActive();
    this.attach();

    for (const type of ["focusin", "mousedown", "keydown", "input", "change", "click", "paste"]) {
      doc.addEventListener(type, (e) => this.intent(e), true);
    }
    client.on("lock", (m) => {
      if (m.room !== this.room || (m.scope ?? "fields") !== "fields") return;
      if (m.id !== undefined) this.pendingLockIds.delete(m.id);
      if (m.id !== undefined && m.holder && m.holder.conn !== this.client.conn) {
        // We asked and someone else has it: our edit started at the same time as theirs.
        this.flash();
      }
      this.state.onLock(m.holder, this.client.conn);
      this.syncHolderActive();
      this.apply();
    });
    client.on("error", (m) => {
      if (m.code !== "forbidden" || m.message !== "cannot edit this item") return;
      if (m.id !== undefined) {
        if (this.pendingLockIds.delete(m.id)) this.state.forbidden = true;
      } else {
        this.state.forbidden = true;
      }
    });
    client.on("event", (m) => {
      if (m.room !== this.room) return;
      this.state.selfId = this.client.user?.id;
      this.state.onEvent(m.kind, m.by, m.fields);
      this.apply();
    });
    client.on("resync", () => {
      this.state.stale = true;
      this.apply();
    });
    client.on("presence", (m) => {
      if (m.room !== this.room) return;
      this.lastUsers = m.users as PresenceUser[];
      this.syncHolderActive();
      this.apply();
    });
    // Reconnected or regranted: rights may have changed; re-request our lock if editing.
    client.on("subscribed", (m) => {
      if (m.room !== this.room) return;
      this.state.forbidden = false;
      this.pendingLockIds.clear();
      if (this.state.dirty && !this.state.lost) this.requestLock();
    });
    // Renewed every third of its lifetime: one lost message never loses the lock.
    const tick = () => {
      const focused = !!this.form()?.contains(doc.activeElement) && doc.hasFocus();
      const action = this.state.tick(Date.now(), focused);
      if (action === "renew") this.requestLock();
      else if (action === "release") this.client.unlock(this.room);
      setTimeout(tick, Math.max(1, this.client.lockTtl / 3) * 1000);
    };
    setTimeout(tick, Math.max(1, this.client.lockTtl / 3) * 1000);
  }

  private syncHolderActive(): void {
    const holder = this.state.holder;
    if (!holder || this.lastUsers === null) {
      this.holderActive = true;
      return;
    }
    const u = this.lastUsers.find((x) => x.id === holder.id);
    this.holderActive = u ? u.active : false;
  }

  private requestLock(force = false): void {
    const id = this.client.lock(this.room, force);
    if (typeof id === "number") {
      if (this.pendingLockIds.size >= 64) {
        const oldest = this.pendingLockIds.values().next().value;
        if (oldest !== undefined) this.pendingLockIds.delete(oldest);
      }
      this.pendingLockIds.add(id);
    }
  }

  private form(): HTMLFormElement | null {
    return this.target.form();
  }

  /** Whether an event target belongs to the locked fields. */
  private inFields(el: Element): boolean {
    if (el.closest(".accordion-button, .accordion-header")) return false; // opening sections is reading
    return this.target.contains(el);
  }

  private intent(e: Event): void {
    const el = e.target instanceof Element ? e.target : null;
    if (!el || !this.inFields(el)) return;
    const control = el.closest(CONTROLS) ?? el.closest("button[type=submit], input[type=submit], button[form]");
    if (!control) return;
    if (!this.state.canEdit()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (el instanceof HTMLElement) el.blur();
      this.flash();
      return;
    }
    const wasDirty = this.state.dirty;
    if (e.type === "input" || e.type === "change" || e.type === "paste") this.state.dirty = true;
    this.state.lastInput = Date.now();
    if (!this.state.mine() && !this.state.forbidden) this.requestLock();
    else if (!wasDirty && this.state.dirty && this.state.mine()) this.apply();
  }

  private flash(): void {
    this.bar.classList.remove("is-flash");
    this.bar.getBoundingClientRect(); // force reflow to restart the animation
    this.bar.classList.add("is-flash");
  }

  /**
   * Follows the form: GLPI loads the ticket tab after the page, and reloads it (tabs,
   * reloadTab()). A new form gets the bar and, if needed, its fields disabled again.
   */
  attach(): void {
    const form = this.form();
    if (form === this.formEl && (!form || this.bar.isConnected)) return;
    const replaced = form !== null && this.lastFormEl !== null && form !== this.lastFormEl;
    this.formEl = form;
    if (form !== null) this.lastFormEl = form;
    this.disabled = []; // those were in the old form
    if (replaced) {
      // GLPI reloaded the form in place with fresh server values.
      this.state.stale = false;
      this.state.staleBy = "";
      this.state.staleFields = [];
      this.state.dirty = false;
      this.state.lost = false;
    }
    if (form) form.parentElement?.insertBefore(this.bar, form);
    this.apply();
  }

  private apply(): void {
    const mode = this.state.mode();
    const blocked = !this.state.canEdit();
    this.setDisabled(blocked);
    this.doc.body.classList.toggle("glpi-rt-fields-locked", blocked);
    const t = this.t;
    const holder = this.state.holder;
    // Reflect another user holding the fields lock on their presence avatar.
    setLockHolder(this.doc, this.room, holder && !this.state.mine() ? holder.id : null, this.client.user?.id);
    this.bar.classList.toggle("is-mine", mode === "mine" && !holder?.reason);
    this.bar.removeAttribute("title");
    const children: Array<Node | string> = [];
    const refresh = () =>
      h("button", { type: "button", class: "btn btn-sm btn-primary", text: t.refresh, onclick: () => this.doc.defaultView?.location.reload() });
    const changedFields = formatFields(this.state.staleFields, this.code);
    switch (mode) {
      case "other": {
        const minutes = Math.floor((Date.now() / 1000 - (holder?.since ?? 0)) / 60);
        const name = holder?.name ?? "";
        const text = holder?.reason === "solution" ? t.solution(name, this.it) : holder?.reason === "pending" ? t.pending(name, this.it) : t.other(name, t.since(minutes), this.it);
        children.push(icon("lock"), h("span", { class: "glpi-rt-editor-text", text }));
        // Held for an answer being written: taking it over would change the status under them.
        if (!this.holderActive && !holder?.reason) {
          children.push(h("button", { type: "button", class: "btn btn-sm btn-outline-warning", text: t.takeOver, onclick: () => this.requestLock(true) }));
        } else if (this.holderActive && !holder?.reason) {
          this.bar.title = t.takeOverHint;
        }
        break;
      }
      case "stale": {
        const text = changedFields ? t.staleFields(this.state.staleBy, changedFields, this.it) : t.stale(this.state.staleBy, this.it);
        children.push(icon("refresh"), h("span", { class: "glpi-rt-editor-text", text }), refresh());
        break;
      }
      case "mine-stale": {
        const text = changedFields ? t.mineStaleFields(this.state.staleBy, changedFields, this.it) : t.mineStale(this.state.staleBy, this.it);
        children.push(icon("alert-triangle"), h("span", { class: "glpi-rt-editor-text", text }), refresh());
        break;
      }
      case "mine":
        if (!holder?.reason) {
          children.push(icon("lock"), h("span", { class: "glpi-rt-editor-text", text: t.mine }));
          if (!this.state.dirty) {
            children.push(h("button", { type: "button", class: "btn btn-sm btn-outline-secondary glpi-rt-editor-release", text: t.release, onclick: () => this.client.unlock(this.room) }));
          } else {
            this.bar.title = t.mineDirtyHint;
          }
        }
        break;
      case "free":
        break; // nothing to say
      case "lost":
        children.push(icon("lock"), h("span", { class: "glpi-rt-editor-text", text: t.lost(holder?.name ?? "") }), refresh());
        break;
    }
    this.bar.replaceChildren(...children);
    this.bar.hidden = children.length === 0;
  }

  /** Disables the fields (and Save) while someone else edits; restores exactly what we changed. */
  private setDisabled(on: boolean): void {
    if (!on) {
      for (const el of this.disabled) (el as HTMLInputElement).disabled = false;
      this.disabled = [];
      return;
    }
    if (this.disabled.length) return;
    const form = this.form();
    if (!form) return;
    const els = [
      ...Array.from(form.elements),
      ...this.target.outside(),
    ] as HTMLInputElement[];
    for (const el of els) {
      if (el.disabled || el.closest(".accordion-header") || el.type === "hidden") continue;
      el.disabled = true; // select2 follows its <select>
      this.disabled.push(el);
    }
  }
}
