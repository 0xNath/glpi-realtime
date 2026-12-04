import { eventIcon, type InboxController, isMiddleClick, isModifiedClick, openPreferences, subEvents } from "./bell.ts";
import { h, icon, safeHref } from "./dom.ts";
import { authors, eventText, type Group, groups, groupText, type InboxApi, type InboxList, type Labels, matchesQuery, type Tab, tabs } from "./inbox.ts";

const NOTICE_DISMISS_MS = 4_000;

/** "today" | "week" | "month" | "" ("today": the browser's day), for the instant `ts` (Unix seconds). */
export function inPeriod(ts: number, period: string, now: Date): boolean {
  if (!period) return true;
  const d = new Date(ts * 1000);
  if (period === "today") return d.toDateString() === now.toDateString();
  const days = period === "week" ? 7 : 30;
  return now.getTime() - d.getTime() <= days * 86400_000;
}

/** Every notification, as a table (front/notifications.php). */
export class InboxPage {
  private readonly root: HTMLElement;
  private readonly ctl: InboxController;
  private readonly api: InboxApi;
  private readonly t: Labels;
  private readonly ring: (() => void) | undefined;
  private tab: Tab = "all";
  private status = "";
  private period = "";
  private query = "";
  private lastList: InboxList | null = null;
  private mounted = false;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  private badgeEl!: HTMLElement;
  private searchInput!: HTMLInputElement;
  private searchClearBtn!: HTMLButtonElement;
  private showReadInput!: HTMLInputElement;
  private statusSelect!: HTMLSelectElement;
  private markAllBtn!: HTMLButtonElement;
  private noticeEl!: HTMLElement;
  private tabsEl!: HTMLElement;
  private contentEl!: HTMLElement;

  constructor(root: HTMLElement, ctl: InboxController, api: InboxApi, t: Labels, ring?: () => void) {
    this.root = root;
    this.ctl = ctl;
    this.api = api;
    this.t = t;
    this.ring = ring;
    root.classList.add("glpi-rt-page");
    ctl.onChange((list) => this.render(list));
  }

  private mount(): void {
    const t = this.t;
    this.mounted = true;
    this.badgeEl = h("span", { class: "badge bg-danger text-white", hidden: true });
    this.searchInput = h("input", {
      type: "search",
      class: "form-control form-control-sm glpi-rt-page-search",
      placeholder: t.searchPlaceholder,
      "aria-label": t.searchPlaceholder,
      oninput: () => this.setQuery(this.searchInput.value),
      onkeydown: (e) => {
        if ((e as KeyboardEvent).key === "Escape" && this.query) {
          e.preventDefault();
          this.setQuery("");
        }
      },
    }) as HTMLInputElement;
    this.searchClearBtn = h(
      "button",
      {
        type: "button",
        class: "glpi-rt-icon-btn glpi-rt-search-clear",
        title: t.clearSearch,
        "aria-label": t.clearSearch,
        hidden: true,
        onclick: () => {
          this.setQuery("");
          this.searchInput.focus();
        },
      },
      icon("x"),
    ) as HTMLButtonElement;
    const searchWrap = h("div", { class: "glpi-rt-page-search-wrap" }, this.searchInput, this.searchClearBtn);

    this.showReadInput = h("input", {
      type: "checkbox",
      class: "form-check-input m-0",
      checked: this.ctl.withRead,
      onchange: (e) => {
        this.ctl.withRead = (e.target as HTMLInputElement).checked;
        void this.ctl.load();
      },
    }) as HTMLInputElement;

    // Named for screen readers: the filters have no visible label (WCAG 4.1.2).
    this.statusSelect = h("select", {
      class: "form-select form-select-sm w-auto",
      "aria-label": t.statusFilter,
      onchange: () => {
        this.status = this.statusSelect.value;
        const list = this.lastList ?? this.ctl.list;
        if (list) this.renderBody(list);
      },
    }) as HTMLSelectElement;

    const periodSelect = h(
      "select",
      {
        class: "form-select form-select-sm w-auto",
        "aria-label": t.periodFilter,
        onchange: () => {
          this.period = periodSelect.value;
          const list = this.lastList ?? this.ctl.list;
          if (list) this.renderBody(list);
        },
      },
      ...Object.entries(t.periods).map(([v, l]) => h("option", { value: v, selected: v === this.period, text: l })),
    ) as HTMLSelectElement;

    this.markAllBtn = h(
      "button",
      {
        type: "button",
        class: "btn btn-sm btn-outline-secondary",
        title: this.markAllTitle(),
        onclick: () => void this.ctl.act({ action: "read_tab", tab: this.tab }),
      },
      icon("checks"),
      " ",
      t.markAll,
    ) as HTMLButtonElement;

    const prefsBtn = h(
      "button",
      {
        type: "button",
        class: "btn btn-sm btn-outline-secondary",
        "aria-label": t.prefs,
        title: t.prefs,
        onclick: () => {
          const list = this.lastList ?? this.ctl.list;
          if (!list) return;
          openPreferences(
            this.root.ownerDocument,
            list,
            t,
            async (p) => {
              await this.api.savePreferences(p);
              await this.ctl.load();
            },
            this.ring,
          );
        },
      },
      icon("settings"),
    );

    this.noticeEl = h("div", { class: "glpi-rt-page-notice", role: "status", "aria-live": "polite", hidden: true });
    this.tabsEl = h("div", { class: "glpi-rt-tabs", role: "tablist" });
    this.contentEl = h("div", { class: "glpi-rt-page-content" });

    this.root.replaceChildren(
      h(
        "div",
        { class: "d-flex align-items-center flex-wrap gap-2 my-3" },
        icon("bell"),
        h("h1", { class: "h2 mb-0 me-2", text: t.title }),
        this.badgeEl,
        h(
          "div",
          { class: "ms-auto d-flex flex-wrap gap-2 align-items-center" },
          searchWrap,
          h("label", { class: "d-flex align-items-center gap-1 small" }, this.showReadInput, t.showRead),
          this.statusSelect,
          periodSelect,
          this.markAllBtn,
          prefsBtn,
        ),
      ),
      this.noticeEl,
      this.tabsEl,
      this.contentEl,
    );
  }

  private markAllTitle(): string {
    const t = this.t;
    return this.tab === "all" || !t.tabs[this.tab] ? t.markAllHint : t.markTabHint(t.tabs[this.tab]);
  }

  private setQuery(value: string): void {
    this.query = value;
    if (this.searchInput.value !== value) this.searchInput.value = value;
    this.searchClearBtn.hidden = value.length === 0;
    const list = this.lastList ?? this.ctl.list;
    if (list) this.renderBody(list);
  }

  private showNotice(text: string, isError: boolean): void {
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeEl.textContent = text;
    this.noticeEl.classList.toggle("is-error", isError);
    this.noticeEl.hidden = false;
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.noticeEl.hidden = true;
      this.noticeEl.textContent = "";
    }, NOTICE_DISMISS_MS);
    (this.noticeTimer as { unref?: () => void }).unref?.();
  }

  render(list: InboxList): void {
    const t = this.t;
    this.lastList = list;
    if (!this.mounted) this.mount();
    const shown = tabs(list.preferences, list.can_see_others, list.interface);
    if (!shown.includes(this.tab)) this.tab = "all";

    const total = list.counts.all ?? 0;
    this.badgeEl.hidden = total === 0;
    this.badgeEl.textContent = total > 0 ? String(total) : "";
    this.showReadInput.checked = this.ctl.withRead;

    const statuses = new Map<number, string>();
    for (const g of groups(list, "all", true)) if (g.object.status_label) statuses.set(g.object.status, g.object.status_label);
    const statusOptions: Array<[string, string]> = [
      ["", t.allStatuses],
      ...[...statuses].sort((a, b) => a[0] - b[0]).map(([v, l]) => [String(v), l] as [string, string]),
    ];
    this.statusSelect.replaceChildren(
      ...statusOptions.map(([v, l]) => h("option", { value: v, selected: v === this.status, text: l })),
    );

    this.markAllBtn.setAttribute("title", this.markAllTitle());
    this.renderTabs(list, shown);
    this.renderBody(list);
  }

  private renderTabs(list: InboxList, shown: Tab[]): void {
    const t = this.t;
    this.tabsEl.replaceChildren(
      ...shown.map((tab) =>
        h(
          "button",
          {
            type: "button",
            role: "tab",
            "data-tab": tab,
            title: t.tabHints[tab],
            class: `glpi-rt-tab${tab === this.tab ? " is-active" : ""}`,
            "aria-selected": String(tab === this.tab),
            onclick: () => {
              this.tab = tab;
              this.markAllBtn.setAttribute("title", this.markAllTitle());
              this.renderTabs(list, shown);
              this.renderBody(list);
            },
          },
          t.tabs[tab],
          list.counts[tab] ? h("span", { class: "glpi-rt-count", text: String(list.counts[tab]) }) : null,
        ),
      ),
    );
  }

  private renderBody(list: InboxList): void {
    const t = this.t;
    const all = groups(list, this.tab, this.ctl.withRead);
    const now = new Date();
    const hasQuery = this.query.trim().length > 0;
    const rows = all.filter(
      (g) =>
        (!this.status || String(g.object.status) === this.status) &&
        inPeriod(g.ts, this.period, now) &&
        (!hasQuery || matchesQuery(list, g, this.query, t)),
    );
    this.contentEl.replaceChildren(
      rows.length === 0
        ? h("div", { class: "glpi-rt-empty", text: hasQuery ? t.noMatches : t.empty })
        : h(
            "div",
            { class: "table-responsive" },
            h(
              "table",
              { class: "table table-hover table-sm card-table" },
              h("thead", {}, h("tr", {}, ...t.columns.map((c) => h("th", { text: c })))),
              h("tbody", {}, ...rows.map((g) => this.row(list, g))),
            ),
          ),
    );
  }

  private row(list: InboxList, g: Group): HTMLElement {
    const t = this.t;
    const o = g.object;
    const latest = g.events[0];
    const href = safeHref(o.url);
    const style = list.preferences.update_message_style;
    const open = (e: Event) => {
      if (!href) return;
      if (isModifiedClick(e)) {
        void this.ctl.act({ action: "read_item", item: g.key });
        return;
      }
      e.preventDefault();
      void this.ctl.act({ action: "read_item", item: g.key }).finally(() => (location.href = href));
    };
    const onAuxClick = (e: Event) => {
      if (href && isMiddleClick(e)) {
        void this.ctl.act({ action: "read_item", item: g.key });
      }
    };
    const assumeBtn =
      g.queue === "new" && o.can_assign
        ? (h(
            "button",
            {
              type: "button",
              class: "btn btn-primary",
              title: t.assumeHint,
              "aria-label": t.assume,
              onclick: () => void this.assume(g.key, assumeBtn!),
            },
            icon("user-plus"),
            " ",
            t.assume,
          ) as HTMLButtonElement)
        : null;
    const actions = h(
      "div",
      { class: "btn-group btn-group-sm" },
      href
        ? h("a", { class: "btn btn-outline-secondary", href, title: t.open, "aria-label": t.open, onclick: open, onauxclick: onAuxClick }, icon("external-link"))
        : null,
      g.unread
        ? h("button", { type: "button", class: "btn btn-outline-secondary", title: t.read, "aria-label": t.read, onclick: () => void this.ctl.act({ action: "read_item", item: g.key }) }, icon("eye"))
        : latest.id > 0
          ? h("button", { type: "button", class: "btn btn-outline-secondary", title: t.unread, "aria-label": t.unread, onclick: () => void this.ctl.act({ action: "unread", id: latest.id }) }, icon("eye-off"))
          : null,
      // Assume, the row's main action: primary (white on blue); Tabler's outline green on a
      // light row has a contrast of 2.55:1, under WCAG's 4.5:1 (axe).
      assumeBtn,
    );
    const details = subEvents(list, g, style, t);
    const detailCell = h(
      "td",
      {},
      h("div", { class: "glpi-rt-n-text" }, groupText(g, style, t), details ? " " : null, details?.toggle ?? null),
      details?.list ?? null,
    );
    return h(
      "tr",
      { class: g.unread ? "is-unread" : "", "data-key": g.key },
      h("td", {}, href ? h("a", { href, text: o.title, onclick: open, onauxclick: onAuxClick }) : o.title),
      h("td", { text: String(o.id) }),
      h("td", { text: g.date, class: "text-nowrap" }),
      h("td", {}, o.status_label ? h("span", { class: "badge glpi-rt-status", text: o.status_label }) : ""),
      h("td", { text: o.priority_label ?? "" }),
      h("td", { text: o.entity ?? "" }),
      h("td", { text: (o.requesters ?? []).join(", ") }),
      h("td", { text: o.type_label ?? o.type }),
      h("td", { text: authors(list, latest, t) }),
      h("td", {}, eventIcon(latest.event), " ", eventText(latest, style, t)),
      detailCell,
      h("td", {}, actions),
    );
  }

  private async assume(item: string, btn: HTMLButtonElement): Promise<void> {
    btn.disabled = true;
    try {
      const res = await this.api.assign(item).catch(() => null);
      if (res?.ok === true) {
        this.showNotice(this.t.assumed, false);
      } else {
        this.showNotice(res?.message || this.t.assumeFailed, true);
      }
      await this.ctl.load();
    } finally {
      btn.disabled = false;
    }
  }
}
