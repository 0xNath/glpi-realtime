import { own, register } from "./i18n.ts";
import { type DraftClient, draftKey, isDraftKind, SharedDrafts } from "./drafts.ts";
import { attachJumpPill, h, icon, type JumpPillHandle } from "./dom.ts";
import { noun } from "./updates.ts";
import { look } from "./presence.ts";
import type { Holder, PresenceUser } from "./protocol.ts";
import { itemtypeOf } from "./room.ts";
import { SEL, tabUrl } from "./glpi.ts";
import type { TabCoordinator } from "./tabs.ts";

/**
 * The ticket timeline, live:
 * - "Alice is writing a followup…" placeholders, from presence (`composing`);
 * - new, edited and deleted followups, tasks, solutions, approvals and documents appear
 *   without reloading: the tab is fetched again as GLPI renders it for this user (rights
 *   included) and only the timeline items that changed are inserted, replaced or removed;
 * - one solution at a time: writing one takes the `solution` lock, and the Solution button
 *   is disabled while someone else writes one or once one was proposed. GLPI enforces it
 *   too (the plugin refuses a second solution).
 */

type Lang = "fr" | "en";

/** Answer forms of GLPI's timeline (`#new-{Class}-block`) → `compose` kind. */
export const ANSWER_KINDS: Record<string, string> = {
  ITILFollowup: "followup",
  TicketTask: "task",
  ChangeTask: "task",
  ProblemTask: "task",
  ITILSolution: "solution",
  TicketValidation: "validation",
  ChangeValidation: "validation",
  Document_Item: "document",
};

/** Item events that change the timeline (the others change the fields). */
export const TIMELINE_EVENTS = /^(followup|task|solution|validation|document)\.(add|update|delete)$/;

const TEXT = register("timeline", {
  fr: {
    composing: {
      followup: (n: string) => `${n} rédige un suivi…`,
      task: (n: string) => `${n} rédige une tâche…`,
      solution: (n: string) => `${n} rédige une solution…`,
      validation: (n: string) => `${n} prépare une demande de validation…`,
      document: (n: string) => `${n} ajoute un document…`,
    },
    solutionBusy: (n: string) => `${n} rédige déjà une solution.`,
    solutionDone: (n: string) => `${n} a déjà proposé une solution. Actualisez la page pour la voir.`,
    solutionLost: (n: string) => `${n} a pris la main sur la solution : la vôtre ne peut pas être enregistrée.`,
    fieldsBusy: (n: string, it: string) => `${n} modifie les champs de ${it} : attendez qu'il ait enregistré avant d'ajouter une solution ou de le mettre en attente.`,
    jumpOne: "Nouvelle entrée",
    jumpMany: (n: number) => `${n} nouvelles entrées`,
  },
  en: {
    composing: {
      followup: (n: string) => `${n} is writing a followup…`,
      task: (n: string) => `${n} is writing a task…`,
      solution: (n: string) => `${n} is writing a solution…`,
      validation: (n: string) => `${n} is preparing an approval request…`,
      document: (n: string) => `${n} is adding a document…`,
    },
    solutionBusy: (n: string) => `${n} is already writing a solution.`,
    solutionDone: (n: string) => `${n} already proposed a solution. Refresh the page to see it.`,
    solutionLost: (n: string) => `${n} took over the solution: yours cannot be saved.`,
    fieldsBusy: (n: string, it: string) => `${n} is editing the fields of ${it}: wait until they save before adding a solution or putting it on hold.`,
    jumpOne: "New entry",
    jumpMany: (n: number) => `${n} new entries`,
  },
});

export function langOf(raw: string): Lang {
  return raw.slice(0, 2).toLowerCase() === "fr" ? "fr" : "en";
}

const ITEM_SEL = SEL.timelineItem;

export function itemKey(el: Element): string {
  const base = `${el.getAttribute("data-itemtype")}:${el.getAttribute("data-items-id")}`;
  const action = el.getAttribute("data-item-action");
  return action ? `${base}:${action}` : base;
}

function baseItemKey(key: string): string {
  const first = key.indexOf(":");
  if (first < 0) return key;
  const second = key.indexOf(":", first + 1);
  return second < 0 ? key : key.slice(0, second);
}

/** Timeline entries (followups, tasks...), without the main description. */
function entries(timeline: Element): Element[] {
  return Array.from(timeline.querySelectorAll(ITEM_SEL)).filter((e) => !e.classList.contains("ITILContent"));
}

/** Newest first (user preference "reverse"): GLPI then puts the answer forms on top. */
export function isReversed(timeline: Element): boolean {
  const answer = timeline.querySelector(`:scope > ${SEL.answerForm}`);
  const content = timeline.querySelector(`:scope > ${SEL.itilContent}`);
  return !!answer && !!content && !!(answer.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** Where new items appear: [parent, before]. */
function newItemsPlace(timeline: Element): [Element, Node | null] {
  const list = entries(timeline);
  const content = timeline.querySelector(`:scope > ${SEL.itilContent}`);
  if (isReversed(timeline)) {
    const first = list[0] ?? content;
    return [timeline, first ?? null];
  }
  const last = list[list.length - 1] ?? content;
  return [timeline, last ? last.nextSibling : null];
}

/** Delay before reloading the tab: 400 ms to group a burst of events, plus up to 1.1 s. */
export function refreshDelay(random: number): number {
  return 400 + Math.floor(random * 1100);
}

export interface SyncResult {
  added: string[];
  replaced: string[];
  removed: string[];
}

export type SyncOp =
  | { op: "remove"; key: string }
  | { op: "replace"; key: string }
  /** After the entry `after` (a key already placed), or before the first one when null. */
  | { op: "insert"; key: string; after: string | null };

/**
 * What to do so that the page's timeline (`local`, keys in page order) shows what GLPI
 * renders now (`remote`): remove what GLPI no longer shows, replace `changed` entries,
 * insert new ones next to their neighbours. Entries being edited here and `fixed` ones
 * (the main description) are never removed or replaced.
 */
export function planSync(local: string[], remote: string[], changed: Set<string>, editing: Set<string>, fixed: Set<string>): SyncOp[] {
  const ops: SyncOp[] = [];
  const theirs = new Set(remote);
  const mine = new Set(local);
  for (const k of local) {
    if (!theirs.has(k) && !fixed.has(k) && !editing.has(k)) {
      ops.push({ op: "remove", key: k });
      mine.delete(k);
    }
  }
  let prev: string | null = null;
  for (const k of remote) {
    if (mine.has(k)) {
      if ((changed.has(k) || changed.has(baseItemKey(k))) && !editing.has(k) && !fixed.has(k)) ops.push({ op: "replace", key: k });
    } else {
      ops.push({ op: "insert", key: k, after: prev });
    }
    prev = k;
  }
  return ops;
}

/**
 * Applies planSync() to the DOM. `insert` puts HTML after or before a node (jQuery in
 * GLPI, so that the inline scripts of timeline items run) and returns the new item.
 */
export function syncTimeline(
  local: Element,
  remote: Element,
  changed: Set<string>,
  insert: (html: string, where: { after?: Element; before?: Node | null; parent: Element }) => Element | null,
): SyncResult {
  const res: SyncResult = { added: [], replaced: [], removed: [] };
  const els = new Map<string, Element>();
  const localKeys: string[] = [];
  const editing = new Set<string>();
  const fixed = new Set<string>();
  for (const el of Array.from(local.querySelectorAll(ITEM_SEL))) {
    const k = itemKey(el);
    els.set(k, el);
    localKeys.push(k);
    if (el.querySelector(SEL.editing)) editing.add(k);
    if (el.classList.contains("ITILContent")) fixed.add(k);
  }
  const html = new Map<string, string>();
  for (const el of Array.from(remote.querySelectorAll(ITEM_SEL))) html.set(itemKey(el), el.outerHTML);

  for (const op of planSync(localKeys, [...html.keys()], changed, editing, fixed)) {
    if (op.op === "remove") {
      els.get(op.key)?.remove();
      els.delete(op.key);
      res.removed.push(op.key);
      continue;
    }
    const where =
      op.op === "replace"
        ? { after: els.get(op.key)!, parent: local }
        : op.after && els.has(op.after)
          ? { after: els.get(op.after)!, parent: local }
          : { before: local.querySelector(ITEM_SEL), parent: local };
    const fresh = insert(html.get(op.key)!, where);
    if (!fresh) continue;
    fresh.classList.add("glpi-rt-new");
    if (op.op === "replace") {
      els.get(op.key)?.remove();
      res.replaced.push(op.key);
    } else {
      res.added.push(op.key);
    }
    els.set(op.key, fresh);
  }
  return res;
}

export interface TimelineClient extends DraftClient {
  user: { id: number; name: string } | null;
  lockTtl: number;
  lock(room: string, force?: boolean, scope?: "fields" | "solution", reason?: "solution" | "pending"): void;
  unlock(room: string, scope?: "fields" | "solution"): void;
  compose(room: string, kind: string | null): void;
  lockOf?(room: string, scope?: "fields" | "solution"): Holder | null;
  presenceOf?(room: string): PresenceUser[] | null;
}

export interface LiveTimelineOptions {
  /** Enable shared answer drafts (default: true). */
  drafts?: boolean;
  /** Enable solution and pending-status field locks (default: true). */
  locks?: boolean;
  /** Cross-tab coordinator: shares fetched timeline HTML across sibling tabs on the same room. */
  tabs?: TabCoordinator;
  /** Called whenever a sibling tab's broadcast HTML satisfied a timeline refresh without HTTP. */
  onSharedTimeline?: () => void;
}

export class LiveTimeline {
  private readonly doc: Document;
  private readonly client: TimelineClient;
  private readonly room: string;
  private readonly t: (typeof TEXT)["en"];
  private readonly locksEnabled: boolean;
  private readonly tabs: TabCoordinator | null;
  private readonly onSharedTimeline: (() => void) | null;
  private composing: string | null = null;
  private composingBlock: Element | null = null;
  private solutionHolder: Holder | null = null;
  /** Whether we held the solution lock on our previous/current connection (survives conn ID change on reconnect). */
  private solutionMine = false;
  /** True between requesting the solution lock and receiving the server's reply (so initial renew works if a reply is delayed). */
  private solutionPending = false;
  /** Connection ID under which we held the solution lock (prevents false self-takeover on fast reconnect). */
  private solutionConn: string | null = null;
  /** Who holds the item's fields (step 4 lock). */
  private fieldsHolder: Holder | null = null;
  /** We hold the fields for an answer that changes the status. */
  private heldFor: "solution" | "pending" | null = null;
  /** "ce ticket", "this change"... */
  private readonly it: string;
  private solutionDoneBy: string | null = null;
  /** Someone else took over our active solution lock: keep showing the warning in applySolution(). */
  private solutionLostBy: string | null = null;
  /** Currently attached `.itil-timeline` element and last non-null element (for two-step tab reload detection). */
  private timelineEl: Element | null = null;
  private lastTimelineEl: Element | null = null;
  /** Edited item keys awaiting DOM replacement mapped to their latest event timestamp. */
  private pending = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private users: PresenceUser[] = [];
  /** Events arrived while the tab was hidden: reload when it is shown. */
  private dirty = false;
  /** Timestamp of the most recent timeline event received by this tab (guards against stale sibling broadcasts). */
  private lastEventAt = 0;
  /** Fetch timestamp of the newest timeline snapshot applied to this tab (prevents out-of-order rollback). */
  private lastAppliedAt = 0;
  /** Floating "jump to live entry" pill while newly inserted items are off-screen. */
  private jumpLive: { handle: JumpPillHandle; count: number; target: Element } | null = null;
  /** Shared answer drafts (step 5): Join / Take over on the placeholders. */
  readonly drafts: SharedDrafts | null;

  constructor(doc: Document, client: TimelineClient, room: string, lang: string, options: LiveTimelineOptions = {}) {
    this.doc = doc;
    this.client = client;
    this.room = room;
    this.t = TEXT[langOf(lang)];
    this.it = noun(itemtypeOf(room), langOf(lang)).this;
    this.locksEnabled = options.locks !== false;
    this.tabs = options.tabs ?? null;
    this.onSharedTimeline = options.onSharedTimeline ?? null;
    this.timelineEl = this.timeline();
    this.lastTimelineEl = this.timelineEl;
    const cachedPresence = client.presenceOf?.(room);
    if (cachedPresence) this.users = cachedPresence;
    if (this.locksEnabled) {
      const cachedFields = client.lockOf?.(room, "fields") ?? null;
      if (cachedFields) {
        this.fieldsHolder = cachedFields;
        if (cachedFields.conn === client.conn && (cachedFields.reason === "solution" || cachedFields.reason === "pending")) {
          this.heldFor = cachedFields.reason;
        }
      }
      const cachedSolution = client.lockOf?.(room, "solution") ?? null;
      if (cachedSolution) {
        this.solutionHolder = cachedSolution;
        this.solutionMine = cachedSolution.conn === client.conn && !!client.conn;
        this.solutionConn = this.solutionMine ? client.conn : null;
      }
    }
    this.tabs?.onTimeline((msg) => {
      if (msg.room !== room) return;
      const timeline = this.timeline();
      if (!timeline || !timeline.isConnected) return;
      // Only adopt sibling HTML when the URL matches our tab and it is at least as fresh as our latest event/apply.
      const myUrl = tabUrl(this.doc, timeline);
      if (myUrl !== msg.url) return;
      const watermark = Math.max(this.lastEventAt, this.lastAppliedAt);
      const fetchedAt = typeof msg.fetchedAt === "number" && Number.isFinite(msg.fetchedAt) ? msg.fetchedAt : null;
      if (watermark > 0 && (fetchedAt === null || fetchedAt < watermark)) return;
      const changed = new Set(this.pending.keys());
      const res = this.applyHtml(timeline, msg.html, changed);
      if (!res) return;
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.dirty = false;
      const cutoff = fetchedAt ?? Date.now();
      for (const [k, ts] of Array.from(this.pending.entries())) {
        if (ts <= cutoff) this.pending.delete(k);
      }
      if (fetchedAt !== null) this.lastAppliedAt = Math.max(this.lastAppliedAt, fetchedAt);
      this.onSharedTimeline?.();
    });
    if (options.drafts !== false) {
      this.drafts = new SharedDrafts(doc, client, room, lang);
      this.drafts.onChange = () => this.renderComposing();
      this.drafts.onContinue = (kind, block) => {
        this.composing = kind;
        this.composingBlock = block ?? null;
        this.client.compose(this.room, kind);
        if (this.locksEnabled && kind === "solution") {
          this.solutionPending = true;
          this.heldFor = "solution";
        }
      };
    } else {
      this.drafts = null;
    }
    if (this.locksEnabled) {
      // "Put on hold" changes the status like a solution: the fields must be free.
      doc.addEventListener("change", (e) => this.onPending(e.target as Element), true);
      doc.addEventListener("click", (e) => this.onClick(e), true);
    }
    if (this.timelineEl && this.users.length > 0) this.renderComposing();
    if (this.locksEnabled && (this.fieldsHolder || this.solutionHolder)) this.applySolution();

    // Bootstrap's collapse events bubble: GLPI's answer blocks open and close.
    doc.addEventListener("shown.bs.collapse", (e) => this.onAnswer(e.target as Element, true));
    doc.addEventListener("hidden.bs.collapse", (e) => this.onAnswer(e.target as Element, false));
    doc.addEventListener("submit", (e) => this.onSubmit(e), true);
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "visible" && this.dirty) {
        this.dirty = false;
        this.schedule();
      }
    });

    client.on("presence", (m) => {
      if (m.room !== room) return;
      this.users = m.users;
      this.renderComposing();
    });
    if (this.locksEnabled) {
      client.on("lock", (m) => {
        if (m.room === room && m.scope === "fields") {
          this.fieldsHolder = m.holder;
          if (m.holder && m.holder.conn === client.conn && (m.holder.reason === "solution" || m.holder.reason === "pending")) {
            this.heldFor = m.holder.reason;
          } else if (this.heldFor && (!m.holder || m.holder.conn !== client.conn)) {
            this.heldFor = null;
          }
          this.applySolution();
          return;
        }
        if (m.room !== room || m.scope !== "solution") return;
        const wasMine = this.solutionMine;
        const prevSolutionConn = this.solutionConn;
        this.solutionHolder = m.holder;
        this.solutionMine = !!m.holder && m.holder.conn === client.conn && !!client.conn;
        this.solutionConn = this.solutionMine ? client.conn : null;
        if (this.solutionMine) {
          this.solutionPending = false;
          this.solutionLostBy = null;
        } else if (m.holder) {
          const selfStaleReplay = prevSolutionConn !== null && m.holder.conn === prevSolutionConn;
          if (selfStaleReplay) {
            // Fast self-reconnect replayed our own old connection before the server reaped it:
            // keep recognizing it and re-acquire once reaped.
            this.solutionConn = prevSolutionConn;
            this.solutionPending = true;
          } else {
            this.solutionPending = false;
            if (wasMine || prevSolutionConn !== null) {
              this.solutionLostBy = m.holder.name;
            }
          }
        } else {
          // Only clear solutionPending if we previously lost the lock (not when a reconnect `sub`
          // snapshot `holder: null` arrives ahead of our re-lock reply).
          if (this.solutionLostBy !== null) this.solutionPending = false;
          this.solutionLostBy = null;
        }
        this.applySolution();
      });
    }
    client.on("event", (m) => {
      if (m.room !== room || !TIMELINE_EVENTS.test(m.kind)) return;
      this.lastEventAt = Date.now();
      if (this.locksEnabled && m.kind === "solution.add" && m.by.id !== client.user?.id) {
        this.solutionDoneBy = m.by.name || "GLPI";
        this.applySolution();
      }
      if (m.item) this.pending.set(`${m.item.type}:${m.item.id}`, this.lastEventAt);
      this.schedule();
    });
    client.on("subscribed", (m) => {
      // Reconnected: tell again what we are writing.
      if (m.room === room && this.composing) {
        client.compose(room, this.composing);
        if (this.locksEnabled && this.composing === "solution" && (this.solutionMine || this.solutionPending)) {
          this.solutionPending = true;
          client.lock(room, false, "solution");
        }
        if (this.locksEnabled && this.heldFor) client.lock(room, false, "fields", this.heldFor);
      }
    });
    if (this.locksEnabled) {
      const renew = () => {
        if (this.composing === "solution" && (this.solutionMine || this.solutionPending)) client.lock(room, false, "solution");
        if (this.heldFor) client.lock(room, false, "fields", this.heldFor);
        setTimeout(renew, Math.max(1, client.lockTtl / 3) * 1000);
      };
      setTimeout(renew, Math.max(1, client.lockTtl / 3) * 1000);
    }
  }

  /** Follows GLPI tab switches and reloads that replace `.itil-timeline` in place. */
  attach(): void {
    const tl = this.timeline();
    if (tl === this.timelineEl && (!tl || tl.isConnected)) return;
    const replaced = tl !== null && this.lastTimelineEl !== null && tl !== this.lastTimelineEl;
    this.timelineEl = tl;
    if (tl !== null) this.lastTimelineEl = tl;
    this.drafts?.pruneDetached();
    if (this.composing && (!this.composingBlock || !this.composingBlock.isConnected)) {
      this.done();
    }
    if (this.jumpLive && !this.jumpLive.target.isConnected) {
      this.jumpLive.handle.dismiss();
      this.jumpLive = null;
    }
    if (!tl) return;
    if (replaced) {
      this.solutionDoneBy = null;
      this.solutionLostBy = null;
      this.pending.clear();
      // Keep lastAppliedAt monotonic so delayed pre-reload sibling broadcasts cannot roll back the fresh DOM.
      this.lastAppliedAt = Math.max(this.lastAppliedAt, Date.now());
    }
    this.renderComposing();
    if (this.locksEnabled) this.applySolution();
  }

  private timeline(): Element | null {
    return this.doc.querySelector(SEL.timeline);
  }

  private kindOf(block: Element | null): string | null {
    const [, cls] = block?.id.match(/^new-(\w+)-block$/) ?? [];
    return cls ? (own(ANSWER_KINDS, cls) ?? null) : null;
  }

  private onAnswer(target: Element, shown: boolean): void {
    const kind = this.kindOf(target);
    if (!kind) return;
    if (shown) {
      this.composing = kind;
      this.composingBlock = target;
      this.client.compose(this.room, kind);
      if (this.locksEnabled) {
        if (kind === "solution" && this.solutionFree()) {
          this.solutionPending = true;
          this.client.lock(this.room, false, "solution");
          this.holdFields("solution");
        }
        // GLPI loads the form after the block opens; "on hold" may be checked by default.
        for (const ms of [300, 1000, 2500]) setTimeout(() => this.checkPending(target), ms);
      }
    } else if (this.composing === kind) {
      this.done();
    }
  }

  private done(): void {
    if (this.locksEnabled) {
      if (this.composing === "solution") {
        this.solutionPending = false;
        this.solutionMine = false;
        this.solutionConn = null;
        this.client.unlock(this.room, "solution");
        if (this.solutionLostBy) {
          this.solutionLostBy = null;
          this.applySolution();
        }
      }
      this.releaseFields();
    }
    this.composing = null;
    this.composingBlock = null;
    this.client.compose(this.room, null);
  }

  private onSubmit(e: Event): void {
    const form = e.target as Element;
    const block = form.closest?.("[id^='new-'][id$='-block']");
    const kind = this.kindOf(block ?? null);
    if (!kind) return;
    if (this.locksEnabled && kind === "solution" && !this.solutionFree()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.applySolution();
      return;
    }
    // Saved: the page reloads; nothing more to show to the others.
    this.client.compose(this.room, null);
  }

  /** The Solution button while someone else writes one, or once one was proposed. */
  private onClick(e: Event): void {
    const btn = (e.target as Element).closest?.("[data-bs-target='#new-ITILSolution-block']");
    if (!btn || this.solutionFree() || btn.closest(SEL.solutionBlock)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.applySolution();
  }

  private solutionFree(): boolean {
    const h = this.solutionHolder;
    return !this.solutionDoneBy && (!h || h.conn === this.client.conn) && !this.fieldsBusy();
  }

  /** Someone else holds the fields: no status change may be prepared meanwhile. */
  private fieldsBusy(): boolean {
    const h = this.fieldsHolder;
    return !!h && h.conn !== this.client.conn;
  }

  /** Holds the fields for an answer that changes the status. False when someone else has them. */
  private holdFields(reason: "solution" | "pending"): boolean {
    if (this.fieldsBusy()) return false;
    this.heldFor = reason;
    this.client.lock(this.room, false, "fields", reason);
    return true;
  }

  private releaseFields(): void {
    if (!this.heldFor) return;
    this.heldFor = null;
    this.client.unlock(this.room, "fields");
  }

  /** The "Put on hold" switch of a followup or task being written. */
  private onPending(el: Element | null): void {
    if (!(el instanceof HTMLInputElement) || el.name !== "pending" || el.type !== "checkbox") return;
    const block = el.closest(SEL.anyAnswerBlock);
    if (!block) return;
    if (el.checked) {
      if (!this.holdFields("pending")) {
        el.click(); // unchecks it, and closes GLPI's pending reasons
        this.blockNote(block, this.t.fieldsBusy(this.fieldsHolder?.name ?? "", this.it));
      }
    } else if (this.heldFor === "pending") {
      this.releaseFields();
    }
  }

  private checkPending(block: Element): void {
    const box = block.querySelector<HTMLInputElement>("input[type=checkbox][name='pending']");
    if (box?.checked && this.heldFor !== "pending" && block.classList.contains("show")) this.onPending(box);
  }

  private blockNote(block: Element, text: string): void {
    const body = block.querySelector(SEL.cardBody) ?? block;
    let el = body.querySelector<HTMLElement>(".glpi-rt-solution-note");
    if (!el) {
      el = h("div", { class: "glpi-rt-solution-note", role: "status" });
      body.prepend(el);
    }
    el.textContent = text;
  }

  private note(text: string): void {
    const block = this.doc.querySelector(SEL.solutionBlock);
    const target = block?.querySelector(SEL.cardBody) ?? null;
    let el = this.doc.getElementById("glpi-rt-solution-note");
    if (!text) return el?.remove();
    if (!el) el = h("div", { id: "glpi-rt-solution-note", class: "glpi-rt-solution-note", role: "status" });
    el.textContent = text;
    if (target && !target.contains(el)) target.prepend(el);
  }

  private applySolution(): void {
    const h = this.solutionHolder;
    const other = h && h.conn !== this.client.conn ? h.name : null;
    const fields = this.fieldsBusy() ? this.fieldsHolder!.name : null;
    const why = this.solutionDoneBy
      ? this.t.solutionDone(this.solutionDoneBy)
      : this.solutionLostBy
        ? this.t.solutionLost(this.solutionLostBy)
        : other
          ? this.t.solutionBusy(other)
          : fields
            ? this.t.fieldsBusy(fields, this.it)
            : "";
    this.doc.querySelectorAll<HTMLElement>("[data-bs-target='#new-ITILSolution-block']").forEach((b) => {
      if (b.closest(SEL.solutionBlock)) return; // its own close button
      b.classList.toggle("disabled", !!why);
      b.setAttribute("aria-disabled", String(!!why));
      if (why) b.title = why;
      else b.removeAttribute("title");
    });
    // Already writing one: keep the text, but it cannot be saved.
    this.doc.querySelectorAll<HTMLButtonElement>("#new-ITILSolution-block button[type=submit]").forEach((b) => (b.disabled = !!why));
    this.note(why);
  }

  /** One placeholder per other user writing something here, and per draft left behind. */
  private renderComposing(): void {
    const timeline = this.timeline();
    if (!timeline) return;
    const writers = this.users.filter((u) => u.composing && u.id !== this.client.user?.id);
    const existing = new Map<string, Element>();
    timeline.querySelectorAll(":scope > .glpi-rt-composing:not(.glpi-rt-draft-left)").forEach((el) => existing.set((el as HTMLElement).dataset.uid!, el));
    for (const u of writers) {
      const text = (own(this.t.composing, u.composing ?? "") ?? this.t.composing.followup)(u.name).replace(/…$/, "");
      let el = existing.get(String(u.id)) as HTMLElement | undefined;
      existing.delete(String(u.id));
      if (!el) {
        el = h("div", { class: "timeline-item mb-3 glpi-rt-composing", "data-uid": String(u.id), "aria-live": "polite" });
        el.append(
          h("div", { class: "row" },
            h("div", { class: "col-auto d-flex flex-column" }, h("span", { class: "glpi-rt-avatar", "aria-hidden": "true" })),
            h("div", { class: "col-12 col-sm" },
              h("div", { class: "mt-2 timeline-content card" },
                h("div", { class: "card-body px-3 py-2 glpi-rt-muted" }, icon("pencil"), " ", h("span", { class: "glpi-rt-dots" })),
              ),
            ),
          ),
        );
        const [parent, before] = newItemsPlace(timeline);
        parent.insertBefore(el, before);
      }
      const l = look(u);
      const avatar = el.querySelector<HTMLElement>(".glpi-rt-avatar");
      if (avatar) {
        avatar.textContent = l.text;
        avatar.style.backgroundImage = l.picture ? `url("${l.picture}")` : "";
        avatar.style.backgroundColor = l.picture ? "transparent" : l.bg;
        avatar.style.color = l.fg;
      }
      const dots = el.querySelector<HTMLElement>(".glpi-rt-dots");
      if (dots) dots.textContent = text;
    }
    for (const el of existing.values()) el.remove();

    // Join / Request hand / Take over on shared drafts (followups, tasks, solutions).
    if (!this.drafts) return;
    const attached = new Set<string>();
    for (const u of writers) {
      const el = timeline.querySelector<HTMLElement>(`:scope > .glpi-rt-composing[data-uid="${u.id}"]`);
      if (!el) continue;
      const list = isDraftKind(u.composing) ? this.drafts.forUser(u.composing, u.id) : [];
      const match = list.find((d) => !d.away) ?? list[0];
      if (!match) {
        const body = el.querySelector(SEL.cardBody) ?? el;
        body.querySelector(".glpi-rt-draft-actions")?.remove();
        body.querySelector(".glpi-rt-draft-view")?.remove();
        body.querySelector(".glpi-rt-draft-own-meta")?.remove();
        continue;
      }
      attached.add(draftKey(match.kind, match.draftId));
      this.drafts.decorate(el, match);
    }
    const standalone = this.drafts.standaloneDrafts(attached);
    const keep = new Set(standalone.map((d) => draftKey(d.kind, d.draftId)));
    timeline.querySelectorAll<HTMLElement>(":scope > .glpi-rt-draft-left").forEach((el) => {
      if (!keep.has(el.dataset.draftKey ?? "")) el.remove();
    });
    for (const info of standalone) {
      const key = draftKey(info.kind, info.draftId);
      const isOwn = this.drafts.isOwnOtherSession(info);
      let el = timeline.querySelector<HTMLElement>(`:scope > .glpi-rt-draft-left[data-draft-key="${CSS.escape(key)}"]`);
      if (!el) {
        el = h("div", {
          class: `timeline-item mb-3 glpi-rt-composing glpi-rt-draft-left${isOwn ? " glpi-rt-draft-own" : ""}`,
          "data-draft-key": key,
          "data-kind": info.kind,
          "data-draft-id": info.draftId,
        });
        el.append(
          h("div", { class: "mt-2 timeline-content card" },
            h("div", { class: "card-body px-3 py-2 glpi-rt-muted" }, icon("file-text"), " ", h("span", { class: "glpi-rt-draft-label" })),
          ),
        );
        const [parent, before] = newItemsPlace(timeline);
        parent.insertBefore(el, before);
      } else {
        el.classList.toggle("glpi-rt-draft-own", isOwn);
      }
      const label = el.querySelector<HTMLElement>(".glpi-rt-draft-label");
      if (label) label.textContent = this.drafts.cardLabel(info);
      this.drafts.decorate(el, info);
    }
  }

  /**
   * Reloads the tab soon. A tab in the background waits until it is shown again (one
   * reload, however many events); visible tabs are spread over 1.5 s so that the people
   * on a ticket do not all ask GLPI at the same instant.
   */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.doc.visibilityState === "hidden") {
      this.dirty = true;
      return;
    }
    this.timer = setTimeout(() => void this.refresh(), refreshDelay(Math.random()));
  }

  /** Fetches the tab as GLPI renders it now and merges its timeline into the page. */
  async refresh(): Promise<SyncResult | null> {
    const timeline = this.timeline();
    const url = timeline ? tabUrl(this.doc, timeline) : null;
    if (!timeline || !url) return null;
    const fetchedAt = Date.now();
    const changed = new Set(this.pending.keys());
    const resp = await fetch(url, { credentials: "same-origin", headers: { "X-Requested-With": "XMLHttpRequest" } }).catch(() => null);
    if (!resp?.ok) return null;
    const html = await resp.text().catch(() => null);
    if (html === null || fetchedAt < this.lastAppliedAt) return null;
    if (!timeline.isConnected || this.timeline() !== timeline || tabUrl(this.doc, timeline) !== url) return null;
    const res = this.applyHtml(timeline, html, changed);
    if (!res) return null;
    for (const [k, ts] of Array.from(this.pending.entries())) {
      if (ts <= fetchedAt) this.pending.delete(k);
    }
    this.lastAppliedAt = Math.max(this.lastAppliedAt, fetchedAt);
    this.tabs?.broadcastTimeline(this.room, url, html, fetchedAt);
    return res;
  }

  private applyHtml(timeline: Element, html: string, changed: Set<string>): SyncResult | null {
    const remote = new DOMParser().parseFromString(html, "text/html").querySelector(SEL.timeline);
    if (!remote) return null;
    const $ = globalThis.jQuery;
    const res = syncTimeline(timeline, remote, changed, (itemHtml, where) => {
      // jQuery runs the inline scripts GLPI puts in timeline items (rich text, tooltips).
      if ($) {
        const nodes = $($.parseHTML(itemHtml, this.doc, true));
        if (where.after) $(where.after).after(nodes);
        else if (where.before) $(where.before).before(nodes);
        else $(where.parent).prepend(nodes);
        return nodes.filter(".timeline-item")[0] ?? null;
      }
      const tpl = this.doc.createElement("template");
      tpl.innerHTML = itemHtml;
      const el = tpl.content.firstElementChild;
      if (!el) return null;
      if (where.after) where.after.after(el);
      else where.parent.insertBefore(el, where.before ?? where.parent.firstChild);
      return el;
    });
    // Placeholders stay where new items go.
    this.renderComposing();
    if (res.added.length > 0) this.notifyLiveAdded(timeline, res.added);
    return res;
  }

  private jumpLabel(count: number, reversed: boolean): string {
    const arrow = reversed ? "↑" : "↓";
    return `${count === 1 ? this.t.jumpOne : this.t.jumpMany(count)} ${arrow}`;
  }

  private notifyLiveAdded(timeline: Element, addedKeys: string[]): void {
    const reversed = isReversed(timeline);
    if (this.jumpLive) {
      if (this.jumpLive.target.isConnected) {
        this.jumpLive.count += addedKeys.length;
        this.jumpLive.handle.setLabel(this.jumpLabel(this.jumpLive.count, reversed));
        return;
      }
      this.jumpLive.handle.dismiss();
      this.jumpLive = null;
    }
    const firstKey = addedKeys[0];
    if (!firstKey) return;
    const firstEl = Array.from(timeline.querySelectorAll(ITEM_SEL)).find((el) => itemKey(el) === firstKey);
    if (!firstEl) return;
    const handle = attachJumpPill(this.doc, firstEl, "glpi-rt-jump-live", this.jumpLabel(addedKeys.length, reversed), () => {
      this.jumpLive = null;
    });
    if (handle) this.jumpLive = { handle, count: addedKeys.length, target: firstEl };
  }
}
