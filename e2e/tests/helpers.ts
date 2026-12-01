import { test as base, type Browser, type BrowserContext, type BrowserContextOptions, expect, type Page } from "@playwright/test";

export { expect };

/** Browser contexts opened by login(), closed after each test whatever its outcome. */
const open = new Set<BrowserContext>();

/**
 * Playwright's test, closing the sessions a test opened even when it fails or is skipped
 * half-way: a tab left open on the test ticket would show up in the next tests' presence.
 */
export const test = base.extend<{ closeSessions: void }>({
  closeSessions: [
    async ({}, use) => {
      await use();
      for (const c of open) await c.close().catch(() => {});
      open.clear();
    },
    { auto: true },
  ],
});

export type Who = "alice" | "bob" | "carol";

export const ticketId = Number(process.env.RT_TICKET_ID);
export const room = `Ticket:${ticketId}`;

/**
 * Items of the tests that change them for good (assignment, solution), and changes and
 * problems: created by e2e/env/up.sh; on your GLPI, the tests using one that is not set
 * are skipped.
 */
export const items = {
  assignTicket: Number(process.env.RT_ASSIGN_TICKET_ID ?? 0),
  solutionTicket: Number(process.env.RT_SOLUTION_TICKET_ID ?? 0),
  slaTicket: Number(process.env.RT_SLA_TICKET_ID ?? 0),
  notifyTicket: Number(process.env.RT_NOTIFY_TICKET_ID ?? 0),
  sharedTicket: Number(process.env.RT_SHARED_TICKET_ID ?? 0),
  change: Number(process.env.RT_CHANGE_ID ?? 0),
  problem: Number(process.env.RT_PROBLEM_ID ?? 0),
  computer: Number(process.env.RT_COMPUTER_ID ?? 0),
  project: Number(process.env.RT_PROJECT_ID ?? 0),
  projectTask: Number(process.env.RT_PROJECT_TASK_ID ?? 0),
};

/**
 * page.goto, once more if the host's network changed meanwhile: restarting a container
 * (resilience.spec.ts restarts Valkey) recreates its interface on the host, and Chromium
 * aborts navigations in flight with ERR_NETWORK_CHANGED. Any other failure is not retried.
 */
export async function goto(page: Page, url: string) {
  return retrying(() => page.goto(url), (e) => String(e).includes("ERR_NETWORK_CHANGED"), { timeout: 15_000 });
}

/**
 * Runs `attempt` again, after growing pauses (expect.toPass's intervals), while it throws
 * an error `again` accepts, until `options.timeout`; any other error is thrown at once.
 */
export async function retrying<T>(
  attempt: () => Promise<T>,
  again: (e: unknown) => boolean,
  options: { timeout: number; intervals?: number[] },
): Promise<T> {
  let out: { value: T } | { error: unknown } | undefined;
  await expect(async () => {
    try {
      out = { value: await attempt() };
    } catch (error) {
      if (again(error)) throw error;
      out = { error };
    }
  }).toPass(options);
  if (!out || "error" in out) throw out?.error;
  return out.value;
}

/** Opens an item's form; returns the HTTP status. */
export async function openItem(s: Session, itemtype: string, id: number): Promise<number> {
  const resp = await goto(s.page, `/front/${itemtype.toLowerCase()}.form.php?id=${id}`);
  return resp?.status() ?? 0;
}

export interface Session {
  who: Who;
  context: BrowserContext;
  page: Page;
  /** JSON frames received on /ws, in order. */
  frames: Array<Record<string, any>>;
  /** JSON frames sent on /ws, in order. */
  sent: Array<Record<string, any>>;
}

function password(who: Who): string {
  const p = process.env[`RT_${who.toUpperCase()}_PASSWORD`];
  if (!p) throw new Error(`RT_${who.toUpperCase()}_PASSWORD missing in .e2e.env`);
  return p;
}

/** Logs a test account in, in its own isolated browser context (`options`: its timezone...). */
export async function login(browser: Browser, who: Who, options: BrowserContextOptions = {}): Promise<Session> {
  const context = await browser.newContext(options);
  open.add(context);
  context.on("close", () => open.delete(context));
  const page = await focusedPage(context);
  const frames: Session["frames"] = [];
  const sent: Session["sent"] = [];
  page.on("websocket", (ws) => {
    if (!ws.url().endsWith("/ws")) return;
    const keep = (into: Session["frames"]) => (f: { payload: string | Buffer }) => {
      if (typeof f.payload === "string") {
        try {
          into.push(JSON.parse(f.payload));
        } catch {
          /* not JSON */
        }
      }
    };
    ws.on("framereceived", keep(frames));
    ws.on("framesent", keep(sent));
  });
  // The web server may rate-limit logins (HTTP 429, e.g. nginx limit_req on login.php):
  // several tests log in quickly one after the other, so try again after a pause.
  const rateLimited = new Error("login rate-limited (HTTP 429)");
  const resp = await retrying(
    async () => {
      await goto(page, "/");
      await page.fill("#login_name", `rt-${who}`);
      await page.fill("#login_password", password(who));
      const [resp] = await Promise.all([
        page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/login.php")),
        page.click("button[name=submit]"),
      ]);
      if (resp.status() === 429) throw rateLimited;
      return resp;
    },
    (e) => e === rateLimited,
    { intervals: [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000], timeout: 40_000 },
  );
  expect(resp.status(), `rt-${who}: login answered HTTP ${resp.status()}`).toBeLessThan(400);
  await page.waitForLoadState();
  // Logged in: GLPI's user menu is there, not the login form.
  await expect(page.locator("#login_name")).toHaveCount(0);
  await expect(page.locator("header .avatar").first()).toBeVisible();
  return { who, context, page, frames, sent };
}

/**
 * Headless tabs are never "focused" by default: emulate a tab in the foreground,
 * like a real user looking at it.
 */
export async function focusedPage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  return page;
}

/** Simulates the tab going to the background (or back). */
export async function setTabVisible(page: Page, visible: boolean): Promise<void> {
  await page.evaluate((v) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (v ? "visible" : "hidden") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
}

/** Switches the active GLPI profile (the account must have it). */
export async function useProfile(s: Session, name: string): Promise<void> {
  const button = s.page.locator("form[action$='/Session/ChangeProfile'] button", { hasText: name }).first();
  await expect(button, `rt-${s.who} must have the ${name} profile`).toHaveCount(1);
  await Promise.all([s.page.waitForEvent("load"), button.evaluate((b: HTMLButtonElement) => b.form!.submit())]);
  await expect(s.page.locator("body")).toContainText(name);
}

/** Opens the test ticket; returns the HTTP status of the page. */
export async function openTicket(s: Session): Promise<number> {
  const resp = await goto(s.page, `/front/ticket.form.php?id=${ticketId}`);
  return resp?.status() ?? 0;
}

/** Test accounts must be set up as documented in e2e/README.md. */
export async function openTicketAsAllowed(s: Session): Promise<void> {
  const status = await openTicket(s);
  expect(status, `rt-${s.who} must be able to open ticket ${ticketId} (default profile Technician?)`).toBe(200);
}

export async function clientState(page: Page): Promise<string | undefined> {
  return page.evaluate(() => (window as any).glpiRealtime?.state);
}

export async function waitForFrame(s: Session, pred: (f: Record<string, any>) => boolean, label: string) {
  await expect.poll(() => s.frames.some(pred), { message: `${s.who}: waiting for ${label}` }).toBe(true);
  return s.frames.find(pred)!;
}

/**
 * Waits until `s` has received every presence change the server made so far in `r`: its tab
 * goes to the background and back, and the lists the server sends it for that are read
 * after any earlier change (a member's own activity change refreshes the room for all its
 * members, in order). The last `presence` frame of `s` for `r` is then up to date; returns it.
 */
export async function presenceSettled(s: Session, r: string = room): Promise<Record<string, any>> {
  const me = (await waitForFrame(s, (f) => f.t === "hello", "hello")).user.id;
  let last: Record<string, any> | undefined;
  for (const active of [false, true]) {
    const from = s.frames.length;
    await setTabVisible(s.page, active);
    await expect
      .poll(
        () => {
          last = s.frames.slice(from).findLast((f) => f.t === "presence" && f.room === r && f.users.some((u: any) => u.id === me && u.active === active));
          return !!last;
        },
        { message: `${s.who}: waiting for its own activity (${active}) in the presence of ${r}` },
      )
      .toBe(true);
  }
  return last!;
}

/** Opens one of GLPI's answer forms (followup, solution...) and waits for its editor. */
export async function openAnswer(page: Page, cls: string): Promise<void> {
  // GLPI 12 loads the answer forms after the page.
  await expect(page.locator(`#new-${cls}-block`), `no ${cls} answer form`).toBeAttached({ timeout: 15_000 });
  await page.evaluate((cls) => {
    const block = document.getElementById(`new-${cls}-block`);
    if (!block) throw new Error(`no ${cls} answer form`);
    (window as any).bootstrap.Collapse.getOrCreateInstance(block, { toggle: false }).show();
  }, cls);
  await expect(page.locator(`#new-${cls}-block textarea[name='content']`)).toBeAttached();
}

export async function closeAnswer(page: Page, cls: string): Promise<void> {
  await page.evaluate((cls) => {
    (window as any).bootstrap.Collapse.getOrCreateInstance(document.getElementById(`new-${cls}-block`)!).hide();
  }, cls);
}

/** Types into the TinyMCE editor of an answer form. */
export async function typeAnswer(page: Page, cls: string, text: string): Promise<void> {
  await expect
    .poll(() => page.evaluate((cls) => {
      const area = document.querySelector<HTMLTextAreaElement>(`#new-${cls}-block textarea[name='content']`);
      return !!(area && (window as any).tinymce?.get(area.id)?.initialized);
    }, cls))
    .toBe(true);
  await page.evaluate(({ cls, text }) => {
    const area = document.querySelector<HTMLTextAreaElement>(`#new-${cls}-block textarea[name='content']`)!;
    const ed = (window as any).tinymce.get(area.id);
    ed.setContent(`<p>${text}</p>`);
    ed.fire("input");
  }, { cls, text });
}

