import type { Page } from "@playwright/test";

import { confirmIdentity, expect, glpiConsole, goto, items, login, ownItems, type Session, test, waitForFrame } from "./helpers.ts";

/** Opens the bell, with read notifications shown too (they stay listed once read). */
async function openBell(page: Page) {
  await page.locator(".glpi-rt-bell-button").click();
  const panel = page.locator(".glpi-rt-bell-panel");
  await expect(panel).toBeVisible();
  const showRead = panel.locator(".glpi-rt-bell-foot input[type=checkbox]");
  if (!(await showRead.isChecked())) await showRead.check();
  return panel;
}

/** The answer of the plugin endpoint a click sends (its POST, GLPI 11's CSRF token included). */
async function posted(page: Page, endpoint: string, click: () => Promise<void>) {
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes(`/plugins/realtime/ajax/${endpoint}`)),
    click(),
  ]);
  expect(resp.status(), `${endpoint}: HTTP ${resp.status()}`).toBe(200);
  return resp.json();
}

test("a notification can be marked read and unread", async ({ browser, item }) => {
  // Hers on a ticket of the test; on your GLPI, any (opening an item reads its
  // notifications: other tests do).
  const ticket = await item("notifiedTicket");
  const alice = await login(browser, "alice");
  const panel = await openBell(alice.page);
  let key = ticket.room;
  if (!ticket.id) {
    await expect(panel.locator(".glpi-rt-n, .glpi-rt-empty").first()).toBeVisible();
    if ((await panel.locator(".glpi-rt-n").count()) === 0) test.skip(true, "rt-alice has no notification");
    key = (await panel.locator(".glpi-rt-n").first().getAttribute("data-key"))!;
  }
  const row = panel.locator(`.glpi-rt-n[data-key="${key}"]`);
  const read = row.getByRole("button", { name: /^(mark as read|marquer comme lu)$/i });
  const unread = row.getByRole("button", { name: /^(mark as unread|marquer comme non lu)$/i });

  const wasUnread = await row.evaluate((el) => el.classList.contains("is-unread"));
  if (!wasUnread) await posted(alice.page, "inbox.php", () => unread.click());
  await expect(row).toHaveClass(/is-unread/);
  await posted(alice.page, "inbox.php", () => read.click());
  await expect(row).not.toHaveClass(/is-unread/);
  if (wasUnread) await posted(alice.page, "inbox.php", () => unread.click());
  await expect(row).toHaveClass(wasUnread ? /is-unread/ : /^(?!.*is-unread)/);
});

test.describe(() => {
  // Every unread notification of rt-alice: other tests read hers meanwhile.
  test.use({ exclusive: true });

  test("mark all as read: the tab shown only, then every tab", async ({ browser, item }) => {
    test.skip(!ownItems, "marks every notification of rt-alice read: the disposable environment only");
    const mine = await item("aliceNotifiedTicket"); // assigned to her: "mine"
    const other = await item("notifiedTicket"); // unassigned, she observes it: "new"
    const alice = await login(browser, "alice");
    const panel = await openBell(alice.page);
    const row = (t: { room: string }) => panel.locator(`.glpi-rt-n[data-key="${t.room}"]`);
    const tab = (name: string) => panel.locator(`.glpi-rt-tab[data-tab="${name}"]`);
    const markAll = panel.getByRole("button", { name: /(mark all as read|tout marquer comme lu)/i });

    await tab("mine").click();
    await expect(row(mine)).toHaveClass(/is-unread/);
    await expect(row(other)).toHaveCount(0);
    // The answer is the list after the change, as the server stored it.
    const unreadOf = (list: { items: { key: string; is_read: boolean }[] }, t: { room: string }) =>
      list.items.filter((i) => i.key === t.room && !i.is_read).length;
    let list = await posted(alice.page, "inbox.php", () => markAll.click());
    expect(unreadOf(list, mine), "mine: read").toBe(0);
    expect(unreadOf(list, other), "new: left unread").toBeGreaterThan(0);
    await expect(row(mine)).not.toHaveClass(/is-unread/);
    await tab("new").click();
    await expect(row(other)).toHaveClass(/is-unread/);

    await tab("all").click();
    await expect(row(other)).toHaveClass(/is-unread/);
    list = await posted(alice.page, "inbox.php", () => markAll.click());
    expect(list.items.filter((i: { is_read: boolean }) => !i.is_read), "all: every notification read").toEqual([]);
    await expect(row(other)).not.toHaveClass(/is-unread/);
    await expect(panel.locator(".glpi-rt-n.is-unread")).toHaveCount(0);
  });
});

test.describe(() => {
  // rt-alice's preferences: the same test repeated elsewhere would change them meanwhile.
  test.use({ exclusive: true });

  test("notification preferences are saved", async ({ browser }) => {
    const alice = await login(browser, "alice");
    const setSoundEnded = async (target?: boolean, expected?: boolean) => {
      const panel = await openBell(alice.page);
      await panel.getByRole("button", { name: /^(preferences|préférences)$/i }).click();
      const form = alice.page.locator(".glpi-rt-prefs");
      await expect(form).toBeVisible();
      const vp = alice.page.viewportSize();
      const formBox = await form.boundingBox();
      const saveBtn = form.getByRole("button", { name: /^(save|enregistrer)$/i });
      const saveBox = await saveBtn.boundingBox();
      if (vp && formBox && saveBox) {
        expect(formBox.height, "preferences dialog stays comfortably below full viewport height").toBeLessThanOrEqual(vp.height - 64);
        expect(saveBox.y + saveBox.height, "Save button stays pinned inside viewport without scrolling").toBeLessThanOrEqual(vp.height);
      }
      const box = form.locator("input[name='sound_ended']");
      const before = await box.isChecked();
      if (expected !== undefined) expect(before, "the saved value is shown").toBe(expected);
      const next = target ?? !before;
      await box.setChecked(next);
      await posted(alice.page, "preferences.php", () => saveBtn.click());
      return { before, next };
    };
    const { before, next } = await setSoundEnded();
    try {
      await alice.page.reload();
      await setSoundEnded(before, next);
    } catch (err) {
      await alice.page.reload().catch(() => {});
      await setSoundEnded(before).catch(() => {});
      throw err;
    }
  });

  test("inbox cache returns X-GLPI-Realtime-Cache hit on repeat GET and invalidates immediately on mutation", async ({ browser, item }) => {
    test.skip(!ownItems, "verifies Valkey inbox cache hit and invalidation (disposable environment only)");
    const ticket = await item("notifiedTicket");
    const alice = await login(browser, "alice");

    const r1 = await alice.page.request.get("/plugins/realtime/ajax/inbox.php?read=0&full=0");
    expect(r1.status()).toBe(200);
    const body1 = await r1.json();
    expect(body1.items.some((i: { key: string; is_read: boolean }) => i.key === ticket.room && !i.is_read)).toBe(true);

    const r2 = await alice.page.request.get("/plugins/realtime/ajax/inbox.php?read=0&full=0");
    expect(r2.status()).toBe(200);
    expect(r2.headers()["x-glpi-realtime-cache"]).toBe("hit");

    const panel = await openBell(alice.page);
    const row = panel.locator(`.glpi-rt-n[data-key="${ticket.room}"]`);
    await expect(row).toHaveClass(/is-unread/);
    await posted(alice.page, "inbox.php", () => row.getByRole("button", { name: /^(mark as read|marquer comme lu)$/i }).click());
    await expect(row).not.toHaveClass(/is-unread/);

    const r3 = await alice.page.request.get("/plugins/realtime/ajax/inbox.php?read=0&full=0");
    expect(r3.status()).toBe(200);
    const body3 = await r3.json();
    expect(body3.items.some((i: { key: string; is_read: boolean }) => i.key === ticket.room && !i.is_read)).toBe(false);

    const r4 = await alice.page.request.get("/plugins/realtime/ajax/inbox.php?read=0&full=0");
    expect(r4.status()).toBe(200);
    expect(r4.headers()["x-glpi-realtime-cache"]).toBe("hit");
  });
});

test("the preferences open even when asked for before the list arrived", async ({ browser }) => {
  const alice = await login(browser, "alice");
  // A slow GLPI: the list the bell loads after the page takes 3 s (a click on the
  // preferences then did nothing, and the nightly e2e timed out on it).
  await alice.page.route("**/plugins/realtime/ajax/inbox.php**", async (route) => {
    if (route.request().method() === "GET") await new Promise((r) => setTimeout(r, 3000));
    await route.fallback();
  });
  await alice.page.reload();
  await alice.page.locator(".glpi-rt-bell-button").click();
  await alice.page.locator(".glpi-rt-bell-panel").getByRole("button", { name: /^(preferences|préférences)$/i }).click();
  await expect(alice.page.locator(".glpi-rt-prefs")).toBeVisible({ timeout: 10_000 });
});

test("assume: a technician assigns themselves an unassigned ticket from the bell", async ({ browser, item }) => {
  const ticket = await item("assignTicket");
  test.skip(!ticket.id, "RT_ASSIGN_TICKET_ID is not set (an unassigned ticket rt-alice may take)");
  const alice = await login(browser, "alice");
  if (!ownItems) {
    // Your GLPI's ticket is assigned for good: once the test ran, there is nothing left to test.
    const aliceId = (await waitForFrame(alice, (f) => f.t === "hello", "hello")).user.id;
    await alice.page.goto(`/front/ticket.form.php?id=${ticket.id}`);
    const assigned = alice.page.locator("select[data-actor-type='assign']");
    await expect(assigned).toBeAttached();
    test.skip(await assigned.locator(`option[value='User_${aliceId}']`).count() > 0, "already assigned to rt-alice by an earlier run");
  }
  const panel = await openBell(alice.page);
  const row = panel.locator(`.glpi-rt-n[data-key="${ticket.room}"]`);
  await expect(row).toBeVisible();
  const res = await posted(alice.page, "assign.php", () => row.getByRole("button", { name: /^(assume|prendre en charge)$/i }).click());
  expect(res.ok, res.message).toBe(true);
  await alice.page.goto(`/front/ticket.form.php?id=${ticket.id}`);
  await expect(alice.page.locator("#itil-form")).toContainText(/alice/i); // her login or her name
});

test("the bell warns of an assigned ticket's time to resolve", async ({ browser }) => {
  test.skip(!items.slaTicket, "RT_SLA_TICKET_ID is not set (a ticket assigned to rt-alice, due soon, after the slaalert task ran)");
  const alice = await login(browser, "alice");
  const panel = await openBell(alice.page);
  const row = panel.locator(`.glpi-rt-n[data-key="Ticket:${items.slaTicket}"]`);
  await expect(row).toContainText(/Time to resolve soon|Échéance de résolution proche/);
});

test("observer, document, pending reason, followups (folded), planning and approval reminders reach the bell", async ({ browser }) => {
  test.skip(!items.notifyTicket, "RT_NOTIFY_TICKET_ID is not set (e2e/env/up.sh: plugins:rtseed:notify, then the slaalert task)");
  const alice = await login(browser, "alice");
  const resp = await alice.page.request.get("/plugins/realtime/ajax/inbox.php?read=1&full=0");
  expect(resp.status()).toBe(200);
  const list = await resp.json();
  const events = list.items.filter((i: { key: string }) => i.key === `Ticket:${items.notifyTicket}`);
  const by = (e: string) => events.find((i: { event: string }) => i.event === e);
  expect(by("actor_added")?.detail, "made an observer").toEqual({ role: "observer" });
  expect(by("document_added"), "a document attached").toBeTruthy();
  expect(by("pending_added")?.detail, "put on hold, with the reason").toEqual({ reason: "e2e: waiting for the supplier" });
  // Folded into her unread notifications: a followup added, edited, then another one.
  expect(by("commented")?.detail, "two new followups, one notification").toEqual({ count: 2 });
  expect(events.filter((i: { event: string }) => ["commented", "followup_updated"].includes(i.event)).length).toBe(1);
  expect(by("status_changed"), "a status changed and back before she looked: nothing").toBeUndefined();
  expect(by("planning_recall")?.detail?.task, "her task's planning reminder").toMatch(/^TicketTask:\d+$/);
  expect(by("validation_reminder")?.detail?.n, "her approval, waiting for two hours (reminder after one)").toBe(2);
  // The bell shows the most important of them for the ticket.
  const panel = await openBell(alice.page);
  await expect(panel.locator(`.glpi-rt-n[data-key="Ticket:${items.notifyTicket}"]`)).toContainText(/Approval still waiting|Validation toujours en attente/);
});

test("the bell never appears inside GLPI modal windows (category add-on-the-fly and display preferences)", async ({ browser, item }) => {
  const ticket = await item("ticket");
  test.skip(!ticket.id, "RT_TICKET_ID is not set");
  // Bob is admin and can add ITIL categories on the fly from a ticket form.
  const bob = await login(browser, "bob");
  await goto(bob.page, `/front/ticket.form.php?id=${ticket.id}`);
  await expect(bob.page.locator(".glpi-rt-bell.is-docked")).toBeVisible();

  const iframeInboxRequests: string[] = [];
  bob.page.on("request", (req) => {
    if (req.url().includes("/plugins/realtime/ajax/inbox.php") && req.frame() !== bob.page.mainFrame()) {
      iframeInboxRequests.push(req.url());
    }
  });

  // 1. Add-on-the-fly ITIL category modal (`_in_modal=1`, Ajax::createIframeModalWindow).
  const addCatBtn = bob.page.locator('[data-bs-target^="#add_dropdown_itilcategories_id"]').first();
  await expect(addCatBtn).toBeVisible();
  const modalTarget = await addCatBtn.getAttribute("data-bs-target");
  expect(modalTarget).toBeTruthy();
  await addCatBtn.click();
  const catIframe = bob.page.locator(`${modalTarget} iframe`).first();
  await expect(catIframe).toBeVisible();
  const catFrame = bob.page.frameLocator(`${modalTarget} iframe`).first();
  await expect(catFrame.locator("form").first()).toBeVisible();
  await expect
    .poll(() =>
      catIframe.evaluate(
        (el: HTMLIFrameElement) =>
          Boolean(el.contentDocument?.URL.includes("itilcategory.form.php") && el.contentDocument.readyState === "complete"),
      ),
    )
    .toBe(true);
  await expect(catFrame.locator('script[src*="realtime.js"]')).toHaveCount(0);
  await expect(catFrame.locator(".glpi-rt-bell")).toHaveCount(0);
  expect(await catIframe.evaluate((el: HTMLIFrameElement) => Boolean((el.contentWindow as Window & { glpiRealtime?: unknown })?.glpiRealtime))).toBe(false);
  // Parent ticket page still keeps its docked bell.
  await expect(bob.page.locator(".glpi-rt-bell.is-docked")).toBeVisible();

  // 2. Display preferences modal on ticket search (iframe without `_in_modal=1` in its URL):
  // PHP still enqueues realtime.js, and the client's isModalContext() guard suppresses booting.
  await goto(bob.page, "/front/ticket.php");
  await expect(bob.page.locator(".glpi-rt-bell.is-docked")).toBeVisible();
  const dispBtn = bob.page.locator("button.show_displaypreference_modal").first();
  await expect(dispBtn).toBeVisible();
  await dispBtn.click();
  const dpIframe = bob.page.locator('iframe[data-testid="display-preference-iframe"]').first();
  await expect(dpIframe).toBeVisible();
  const dpFrame = bob.page.frameLocator('iframe[data-testid="display-preference-iframe"]').first();
  // Wait on real displaypreference.form.php content (not the initial about:blank iframe document).
  await expect(dpFrame.locator("body.in_modal #page")).toBeVisible();
  await expect
    .poll(() =>
      dpIframe.evaluate(
        (el: HTMLIFrameElement) =>
          Boolean(el.contentDocument?.URL.includes("displaypreference.form.php") && el.contentDocument.readyState === "complete"),
      ),
    )
    .toBe(true);
  await expect(dpFrame.locator('script[src*="realtime.js"]')).toHaveCount(1);
  await expect(dpFrame.locator(".glpi-rt-bell")).toHaveCount(0);
  expect(await dpIframe.evaluate((el: HTMLIFrameElement) => Boolean((el.contentWindow as Window & { glpiRealtime?: unknown })?.glpiRealtime))).toBe(false);
  expect(iframeInboxRequests, "no modal iframe may fetch ajax/inbox.php").toEqual([]);
});

/** Sets the user's menu layout (GLPI's preferences, Personalization); returns the previous one. */
async function setLayout(s: Session, layout: "vertical" | "horizontal"): Promise<string> {
  const { page } = s;
  await goto(page, "/front/preference.php?forcetab=Config$1");
  await confirmIdentity(s);
  const select = page.locator("select[name=page_layout]");
  await select.waitFor({ state: "attached" });
  const before = await select.evaluate((el: HTMLSelectElement, v) => {
    const old = el.value;
    el.value = v;
    return old;
  }, layout);
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/front/preference.php")),
    select.evaluate((el: HTMLSelectElement) => el.form!.querySelector<HTMLButtonElement>("button[name=update]")!.click()),
  ]);
  expect(resp.status(), `preferences: HTTP ${resp.status()}`).toBeLessThan(400);
  await page.waitForLoadState();
  return before;
}

test.describe(() => {
  // rt-alice's menu layout, in every page she opens meanwhile: no other test runs.
  test.use({ exclusive: true });

  test("the bell sits left of the search, at the top, with either menu layout", async ({ browser }) => {
    const alice = await login(browser, "alice");
    let before: string | undefined;
    try {
      for (const layout of ["horizontal", "vertical"] as const) {
        const previous = await setLayout(alice, layout);
        before ??= previous;
        await goto(alice.page, "/front/central.php");
        const bell = alice.page.locator(".glpi-rt-bell");
        await expect(bell).toHaveClass(/is-docked/);
        // Its container: GLPI's header (vertical menu) or the bar under it (horizontal menu).
        const container = await bell.evaluate((el) => (el.parentElement!.parentElement!.matches("header") ? "header" : el.parentElement!.parentElement!.classList.contains("secondary-bar") ? "secondary-bar" : "other"));
        expect(container, layout).toBe(layout === "vertical" ? "header" : "secondary-bar");
        expect(await bell.evaluate((el) => el.nextElementSibling?.querySelector("form[role=search]") !== null), `${layout}: just before the search`).toBe(true);
        const bellBox = (await bell.locator(".glpi-rt-bell-button").boundingBox())!;
        const searchBox = (await alice.page.locator("form[role=search]").boundingBox())!;
        expect(bellBox.x + bellBox.width, `${layout}: left of the search`).toBeLessThanOrEqual(searchBox.x);
        expect(Math.abs(bellBox.y + bellBox.height / 2 - (searchBox.y + searchBox.height / 2)), `${layout}: on the search's line`).toBeLessThan(searchBox.height);
        await bell.locator(".glpi-rt-bell-button").click();
        await expect(alice.page.locator(".glpi-rt-bell-panel")).toBeInViewport();
        await alice.page.keyboard.press("Escape");
      }
    } finally {
      // Always: a failure may leave her on either layout.
      if (before) await setLayout(alice, before as "vertical" | "horizontal");
    }
  });

  test("global search off: the bell sits left of the user menu, in the header, with either layout", async ({ browser }) => {
    test.skip(!glpiConsole, "changes GLPI's configuration: disposable environment only (E2E_CONSOLE)");
    const alice = await login(browser, "alice");
    let before: string | undefined;
    await glpiConsole!("config:set", "allow_search_global", "0");
    try {
      for (const layout of ["horizontal", "vertical"] as const) {
        const previous = await setLayout(alice, layout);
        before ??= previous;
        await goto(alice.page, "/front/central.php");
        await expect(alice.page.locator("form[role=search]"), "no global search").toHaveCount(0);
        const bell = alice.page.locator(".glpi-rt-bell");
        await expect(bell).toHaveClass(/is-docked/);
        expect(await bell.evaluate((el) => el.parentElement!.parentElement!.matches("header")), `${layout}: in the header`).toBe(true);
        expect(await bell.evaluate((el) => el.nextElementSibling?.querySelector(".user-menu") !== null), `${layout}: just before the user menu`).toBe(true);
        const bellBox = (await bell.locator(".glpi-rt-bell-button").boundingBox())!;
        const userBox = (await alice.page.locator("header .user-menu").last().boundingBox())!;
        expect(bellBox.x + bellBox.width, `${layout}: left of the user menu`).toBeLessThanOrEqual(userBox.x);
        expect(bellBox.x, `${layout}: on the right half`).toBeGreaterThan(alice.page.viewportSize()!.width / 2);
        expect(Math.abs(bellBox.y + bellBox.height / 2 - (userBox.y + userBox.height / 2)), `${layout}: on the user menu's line`).toBeLessThan(userBox.height);
        await bell.locator(".glpi-rt-bell-button").click();
        await expect(alice.page.locator(".glpi-rt-bell-panel")).toBeInViewport();
        await alice.page.keyboard.press("Escape");
      }
      // Small screen, horizontal menu: left of the user menu shown there, which comes before
      // the menu (collapsed behind its button); opening the menu leaves the bell in place.
      await setLayout(alice, "horizontal");
      await alice.page.setViewportSize({ width: 800, height: 900 });
      await goto(alice.page, "/front/central.php");
      const bell = alice.page.locator(".glpi-rt-bell");
      await expect(bell).toHaveClass(/is-docked/);
      const user = alice.page.locator("header .user-menu").locator("visible=true");
      const bellBox = (await bell.locator(".glpi-rt-bell-button").boundingBox())!;
      const userBox = (await user.boundingBox())!;
      expect(bellBox.x + bellBox.width, "small screen: left of the user menu").toBeLessThanOrEqual(userBox.x);
      await alice.page.locator("header .navbar-toggler").click();
      await expect(alice.page.locator("#navbar-menu")).toBeVisible();
      expect((await bell.locator(".glpi-rt-bell-button").boundingBox())!.y, "small screen: still on the top row").toBeLessThan(userBox.y + userBox.height);
    } finally {
      await glpiConsole!("config:set", "allow_search_global", "1");
      // Always: a failure may leave her on either layout.
      if (before) await setLayout(alice, before as "vertical" | "horizontal");
    }
  });
});
