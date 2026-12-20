/**
 * What the client expects of GLPI's pages, in one place.
 *
 * GLPI offers no hook for most of what the client decorates (the header, the timeline,
 * the search results): it finds them in GLPI's markup, which a GLPI release may change.
 * Every selector of GLPI's markup lives here; the plugin's own markers (written by its
 * PHP hooks, the most stable anchors) are below them.
 *
 * `checkPage` verifies what must hold when the plugin's markers prove the context (an
 * item form was displayed, so its page has a title bar; a ticket's form was displayed,
 * so its timeline is there). A feature whose anchors are missing stays off on that page,
 * and the plugin is told (`report`): its checks (Setup > Plugins > Realtime) say which
 * features GLPI's pages broke, on which GLPI version.
 */

export const SEL = {
  /** GLPI's header: with the vertical menu, and the bar under it with the horizontal one. */
  headerBar: "body > div.page > header > div",
  secondaryBar: "body > div.page > div.secondary-bar > div",
  header: "body > div.page > header",
  /** Standard GLPI page layout wrapper vs. Html::popHeader() / popup body root. */
  pageWrapper: "body > div.page",
  popupBody: "body > div#page",
  search: "form[role=search]",
  userMenu: ".user-menu",
  /** Item pages: the title bar (assets...), the ITIL layout. */
  titleBar: "navigationheader",
  itilContainer: "itil-object-container",
  main: "main, #page",
  /** Tickets, changes, problems: the fields form, the timeline and its entries. */
  itilForm: "itil-form",
  timeline: ".itil-timeline",
  timelineEntry: ".timeline-item",
  timelineItem: ":scope > .timeline-item[data-itemtype][data-items-id]",
  itilContent: ".ITILContent",
  answerForm: "#new-itilobject-form",
  cardBody: ".card-body",
  isPrivate: "input[name='is_private']",
  tabPane: ".tab-pane",
  /** Search results (lists). */
  results: "table.search-results",
  resultRows: "table.search-results tbody tr",
  rowCheckbox: "input.massive_action_checkbox[name^='item[']",
  titleCell: "td[data-searchopt-content-id='1']",
  formLink: "a[href*='.form.php']",
  saveButton: "button[name='update'], input[name='update']",
  editing: ".edit-content.show",
  /** An answer form of the timeline: `new-ITILFollowup-block`, `new-ITILSolution-block`... */
  answerBlock: (cls: string) => `new-${cls}-block`,
  anyAnswerBlock: "[id^='new-'][id$='-block']",
  solutionBlock: "#new-ITILSolution-block",
  firstColumn: "td:nth-child(2)",
  resultsWrapper: ".table-responsive",
} as const;

/** The plugin's markers, written by its PHP hooks. */
export const MARK = {
  /** `post_item_form`: a room to join (the item's form was displayed). */
  room: "data-glpi-realtime-room",
  /** `post_item_form`: inside the item's fields form (ConcurrencyGuard). */
  dateMod: "input[name='_glpi_rt_date_mod']",
} as const;

const ITIL = /^(Ticket|Change|Problem):[1-9][0-9]*$/;

export type Feature = "presence" | "timeline" | "bell" | "list";

export interface Missing {
  feature: Feature;
  /** The selectors that matched nothing (or what did not hold). */
  missing: string[];
}

/** The tab of a timeline: GLPI reloads it from this link (the live timeline re-reads it). */
export function tabUrl(doc: Document, timeline: Element): string | null {
  const pane = timeline.closest(SEL.tabPane);
  if (!pane?.id) return null;
  const link = doc.querySelector<HTMLElement>(`a[data-bs-target="#${CSS.escape(pane.id)}"][data-glpi-ajax-content]`);
  return link?.dataset.glpiAjaxContent ?? null;
}

/** Whether the timeline can be followed live: its entries and its tab's link are found. */
export function timelineProblems(doc: Document, timeline: Element): string[] {
  const out: string[] = [];
  const entries = timeline.querySelectorAll(`:scope > ${SEL.timelineEntry}`);
  if (entries.length > 0 && timeline.querySelectorAll(SEL.timelineItem).length === 0) {
    out.push(".timeline-item[data-itemtype][data-items-id]");
  }
  if (!tabUrl(doc, timeline)) out.push(".tab-pane + a[data-glpi-ajax-content]");
  return out;
}

/**
 * What the plugin's markers prove must be on this page, and is not. Only checked where the
 * context is certain, so that a page GLPI draws differently on purpose is never reported.
 */
export function checkPage(doc: Document): Missing[] {
  const out: Missing[] = [];
  const rooms = Array.from(doc.querySelectorAll(`[${MARK.room}]`)).map((el) => el.getAttribute(MARK.room) ?? "");
  if (rooms.length > 0 && !doc.getElementById(SEL.titleBar) && !doc.getElementById(SEL.itilContainer)) {
    out.push({ feature: "presence", missing: [`#${SEL.titleBar}`, `#${SEL.itilContainer}`] });
  }
  if (rooms.some((r) => ITIL.test(r))) {
    const timeline = doc.querySelector(SEL.timeline);
    const problems = timeline ? timelineProblems(doc, timeline) : [SEL.timeline];
    if (problems.length > 0) out.push({ feature: "timeline", missing: problems });
  }
  return out;
}

/** List rows whose item cannot be read (the presence and unread marks of lists). */
export function listProblems(rows: Element[], readable: number): Missing | null {
  // Rows linking to a ticket, change or problem must be read; other lists may hold none.
  const linked = rows.filter((r) => r.querySelector("a[href*='/front/ticket.form.php'], a[href*='/front/change.form.php'], a[href*='/front/problem.form.php']"));
  return linked.length > 0 && readable === 0 ? { feature: "list", missing: [SEL.rowCheckbox, SEL.formLink] } : null;
}

/** The bell found no GLPI header to dock in although the page has one. */
export function bellProblems(doc: Document, docked: boolean): Missing | null {
  return !docked && doc.querySelector(SEL.header) ? { feature: "bell", missing: [SEL.headerBar, SEL.userMenu] } : null;
}

/**
 * Tells the plugin, once per feature and tab, what is missing. Never throws: the report
 * is a courtesy to the administrator, the page goes on without the feature.
 */
export class AnchorReporter {
  private readonly sent = new Set<Feature>();
  private readonly send: (m: Missing & { page: string }) => Promise<unknown>;
  private readonly page: string;

  constructor(send: (m: Missing & { page: string }) => Promise<unknown>, page: string) {
    this.send = send;
    this.page = page;
  }

  report(found: Missing | Missing[] | null): void {
    for (const m of [found ?? []].flat()) {
      if (this.sent.has(m.feature)) continue;
      this.sent.add(m.feature);
      void this.send({ ...m, page: this.page }).catch(() => undefined);
    }
  }
}

/** Reads the user/interface/profile scope emitted by the plugin (`u{uid}:{iface}:p{profile}`). */
export function userScope(doc: Document): string | null {
  const raw = doc.querySelector?.<HTMLMetaElement>('meta[name="glpi-realtime-user"]')?.content?.trim() ?? "";
  return /^u[1-9]\d*:(?:central|helpdesk):p\d+$/.test(raw) ? raw : null;
}

/** Extracts the numeric GLPI user ID from a validated `userScope()` string. */
export function userIdFromScope(scope: string | null): number | null {
  const m = scope ? /^u([1-9]\d*):/.exec(scope) : null;
  return m ? Number(m[1]) : null;
}

/**
 * Whether this document is rendered inside a GLPI modal or embedded popup frame (e.g.
 * "add on the fly" dropdown forms, display preferences, Infocom modals, embedded
 * dashboards) where the parent GLPI page already runs the client and no floating bell
 * or duplicate toasts should appear.
 *
 * Full GLPI embedded inside an external (non-GLPI) portal iframe is not treated as a
 * modal: cross-origin frames have `frameElement === null`, and same-origin non-GLPI
 * parents neither wrap the iframe in `.modal` nor expose `CFG_GLPI` / `glpiRealtime`.
 */
export function isModalContext(win: Window, doc: Document): boolean {
  const body = doc.body;
  if (body?.classList?.contains("in_modal") || body?.classList?.contains("iframed")) {
    return true;
  }
  // GLPI's Html::popHeader() (even when called with $in_modal = false) renders
  // `<body><div id="page">` directly without `<div class="page">`.
  if (Boolean(doc.querySelector?.(SEL.popupBody)) && !doc.querySelector?.(SEL.pageWrapper)) {
    return true;
  }
  try {
    const search = win.location?.search ?? (typeof location !== "undefined" ? location.search : "") ?? "";
    if (search) {
      const flag = new URLSearchParams(search).get("_in_modal");
      if (flag !== null) {
        const v = flag.trim().toLowerCase();
        if (v !== "" && v !== "0" && v !== "false") return true;
      }
    }
  } catch {
    /* opaque or unavailable location */
  }
  try {
    const frame = win.frameElement;
    if (frame) {
      if (frame.closest?.(".modal")) return true;
      const parent = win.parent as (Window & { CFG_GLPI?: unknown; glpiRealtime?: unknown }) | null;
      if (parent && parent !== win && (parent.CFG_GLPI !== undefined || parent.glpiRealtime !== undefined)) {
        return true;
      }
    }
  } catch {
    /* cross-origin frame: leave full GLPI pages embedded in external portals working */
  }
  return false;
}
