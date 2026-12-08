import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { test as base, type Browser, type BrowserContext, type BrowserContextOptions, expect, type Page, type TestInfo } from "@playwright/test";

export { expect };

/** Browser contexts opened by login(), closed after each test whatever its outcome. */
const open = new Set<BrowserContext>();

export type Who = "alice" | "bob" | "carol";

/**
 * The command creating an item of a test (plugins:rtseed:item), in the disposable
 * environment only (E2E_SEED, written by e2e/env/up.sh): each test then has its own items
 * and tests run in parallel (playwright.config.ts). On your GLPI, tests share the items
 * of ../.e2e.env and run one at a time.
 */
const seeder = process.env.E2E_SEED;
export const ownItems = !!seeder;

/** The items a test may ask for; `env`: the shared one, on your GLPI (0: none, skipped). */
const kinds = {
  ticket: { type: "Ticket", env: "RT_TICKET_ID" },
  /** Unassigned: rt-alice may assign herself (the test does). */
  assignTicket: { type: "Ticket", env: "RT_ASSIGN_TICKET_ID" },
  /** Assigned to rt-alice, so that she may solve it (the test does). */
  solutionTicket: { type: "Ticket", env: "RT_SOLUTION_TICKET_ID", assign: ["rt-alice"] },
  /** Assigned to rt-alice: what others add to it is new for her. */
  aliceTicket: { type: "Ticket", env: "RT_SLA_TICKET_ID", assign: ["rt-alice"] },
  /** Observed by rt-alice and rt-carol. */
  sharedTicket: { type: "Ticket", env: "RT_SHARED_TICKET_ID", observer: ["rt-alice", "rt-carol"] },
  /** Observed by rt-alice, with a followup: a notification in her bell. */
  notifiedTicket: { type: "Ticket", env: "", observer: ["rt-alice"], followup: "A followup of the end-to-end tests." },
  /** Assigned to rt-alice, with a followup: a notification in her "mine" tab. */
  aliceNotifiedTicket: { type: "Ticket", env: "", assign: ["rt-alice"], followup: "A followup of the end-to-end tests." },
  change: { type: "Change", env: "RT_CHANGE_ID" },
  problem: { type: "Problem", env: "RT_PROBLEM_ID" },
  computer: { type: "Computer", env: "RT_COMPUTER_ID" },
  project: { type: "Project", env: "RT_PROJECT_ID" },
  projectTask: { type: "ProjectTask", env: "RT_PROJECT_TASK_ID" },
} satisfies Record<string, { type: string; env: string; assign?: string[]; observer?: string[]; followup?: string }>;
export type Kind = keyof typeof kinds;

export interface Item {
  itemtype: string;
  /** 0 when the shared item is not set (on your GLPI): the test skips itself. */
  id: number;
  room: string;
  /** In its name, unique: what a list is filtered on (only for an item of the test). */
  token?: string;
}

const run = promisify(execFile);

/** Items the running test created ("<type>:<id>"), purged once it passed. */
const created: string[] = [];

/** GLPI's console in the disposable environment (E2E_CONSOLE, written by up.sh); undefined elsewhere. */
export const glpiConsole = process.env.E2E_CONSOLE
  ? async (...args: string[]) => (await run("sh", ["-c", `${process.env.E2E_CONSOLE} "$@"`, "sh", ...args], { timeout: 30_000 })).stdout
  : undefined;

/** Runs plugins:rtseed:item (E2E_SEED is a command line, as E2E_VALKEY_RESTART: arguments passed apart). */
async function seed(args: string[]): Promise<string> {
  const { stdout } = await run("sh", ["-c", `${seeder} "$@"`, "sh", ...args], { timeout: 30_000 });
  return stdout;
}

async function createItem(kind: Kind, testInfo: TestInfo): Promise<Item> {
  const k: { type: string; env: string; assign?: string[]; observer?: string[]; followup?: string } = kinds[kind];
  if (!seeder) {
    const id = Number(process.env[k.env] ?? 0) || 0;
    return { itemtype: k.type, id, room: `${k.type}:${id}` };
  }
  const token = `e2e${randomBytes(5).toString("hex")}`;
  const args = ["--type", k.type, "--name", `glpi-realtime ${kind} ${token}`];
  for (const login of k.assign ?? []) args.push("--assign", login);
  for (const login of k.observer ?? []) args.push("--observer", login);
  if (k.followup) args.push("--followup", k.followup);
  const stdout = await seed(args);
  const id = Number(/^id=(\d+)$/m.exec(stdout)?.[1] ?? 0);
  if (!id) throw new Error(`plugins:rtseed:item ${args.join(" ")}: ${stdout}`);
  created.push(`${k.type}:${id}`);
  testInfo.annotations.push({ type: "item", description: `${k.type}:${id} (${kind})` });
  return { itemtype: k.type, id, room: `${k.type}:${id}`, token };
}

/**
 * A list of GLPI's (tickets, computers...) showing the item on its first page: filtered on
 * its name when it is the test's own (other tests create items meanwhile).
 */
export function listUrl(item: Item): string {
  const base = `/front/${item.itemtype.toLowerCase()}.php`;
  if (!item.token) return base;
  const q = new URLSearchParams({ "criteria[0][field]": "1", "criteria[0][searchtype]": "contains", "criteria[0][value]": item.token });
  return `${base}?${q}`;
}

/**
 * Tests changing what all others see (settings of GLPI or the plugin, the menu layout of
 * a test account, Valkey restarted) run alone: `test.use({ exclusive: true })`. A lock
 * shared by the workers (E2E_LOCK_DIR, e2e/global-setup.ts): an exclusive test waits for
 * the tests running to end, and no test starts while it runs.
 */
async function lock(exclusive: boolean, id: string): Promise<() => void> {
  const dir = process.env.E2E_LOCK_DIR;
  if (!dir) return () => {};
  const excl = join(dir, "exclusive");
  const readers = join(dir, "running");
  const until = async (ok: () => boolean) => {
    while (!ok()) await new Promise((r) => setTimeout(r, 100));
  };
  if (exclusive) {
    await until(() => {
      try {
        mkdirSync(excl); // atomic: one exclusive test at a time
        return true;
      } catch {
        return false;
      }
    });
    await until(() => readdirSync(readers).length === 0);
    return () => rmSync(excl, { recursive: true, force: true });
  }
  for (;;) {
    await until(() => !existsSync(excl));
    const mine = join(readers, id);
    writeFileSync(mine, "");
    // An exclusive test that took the lock meanwhile waits for this file: leave it first.
    if (!existsSync(excl)) return () => rmSync(mine, { force: true });
    rmSync(mine, { force: true });
  }
}

/**
 * Content-Security-Policy violations of the running test's pages. GLPI 13 sends a CSP
 * (scripts need the page's nonce): the plugin's script, and what it inserts (timeline items
 * with GLPI's inline scripts), must run under it. GLPI 11 and 12 send none.
 */
const cspViolations: string[] = [];

/**
 * Watches the pages of a context: CSP violations (checked after each test), and with
 * E2E_BROWSER_LOG=<file>, every console error and warning and uncaught error, appended
 * to that file with the test's name (to look for deprecations against a newer GLPI).
 */
function watchBrowser(context: BrowserContext, who: Who): void {
  const file = process.env.E2E_BROWSER_LOG;
  const name = base.info().titlePath.join(" > ");
  const watch = (p: Page) => {
    p.on("console", (m) => {
      if (m.type() === "error" && m.text().startsWith("CSP violation: ")) cspViolations.push(`${who}: ${m.text()}`);
      if (file && (m.type() === "error" || m.type() === "warning")) {
        appendFileSync(file, `[${name}] ${who} ${m.type()}: ${m.text()} @ ${JSON.stringify(m.location())}\n`);
      }
    });
    if (file) p.on("pageerror", (e) => appendFileSync(file, `[${name}] ${who} pageerror: ${e.stack ?? e}\n`));
  };
  context.pages().forEach(watch);
  context.on("page", watch);
}

/**
 * Playwright's test, with:
 * - `item(kind)` and `ticket`: an item of the test's own (its shared one on your GLPI);
 * - the sessions a test opened closed even when it fails or is skipped half-way (a tab left
 *   open on an item would show up in the next tests' presence); then its own items purged
 *   if it passed (nothing piles up in the bells run after run; a failed test's stay);
 * - exclusive tests run alone (see lock());
 * - no Content-Security-Policy violation on the test's pages (see watchBrowser()).
 */
export const test = base.extend<{ exclusive: boolean; lock: void; closeSessions: void; item: (kind: Kind) => Promise<Item>; ticket: Item }>({
  exclusive: [false, { option: true }],
  lock: [
    async ({ exclusive }, use, testInfo) => {
      const release = await lock(exclusive, `${testInfo.workerIndex}-${testInfo.testId}-${testInfo.repeatEachIndex}-${testInfo.retry}`);
      try {
        await use();
      } finally {
        release();
      }
    },
    // Waiting for the lock does not count in the test's time.
    { auto: true, timeout: 600_000 },
  ],
  closeSessions: [
    async ({ lock: _ }, use, testInfo) => {
      await use();
      for (const c of open) {
        await pendingSaves.get(c)?.catch(() => {});
        const who = reusing.get(c);
        if (who) {
          const cookies = await c.cookies().catch(() => null);
          if (cookies) saved.set(who, { cookies, origins: [] });
        }
        pendingSaves.delete(c);
        await c.close().catch(() => {});
      }
      open.clear();
      const violations = cspViolations.splice(0);
      const mine = created.splice(0);
      expect(violations, "Content-Security-Policy violations (GLPI 13 and later)").toEqual([]);
      if (mine.length > 0 && (testInfo.status === "passed" || testInfo.status === "skipped")) {
        await seed(mine.flatMap((i) => ["--purge", i]));
      }
    },
    { auto: true },
  ],
  item: async ({}, use, testInfo) => {
    await use((kind) => createItem(kind, testInfo));
  },
  ticket: async ({ item }, use) => {
    const t = await item("ticket");
    expect(t.id, "RT_TICKET_ID is not set").toBeGreaterThan(0);
    await use(t);
  },
});

/**
 * Shared items of e2e/env/up.sh that tests only read (alerts of automatic actions run
 * once, at setup); on your GLPI, the tests using one that is not set are skipped.
 */
export const items = {
  slaTicket: Number(process.env.RT_SLA_TICKET_ID ?? 0),
  notifyTicket: Number(process.env.RT_NOTIFY_TICKET_ID ?? 0),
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
  /** WebSocket URLs opened by this page (direct or via SharedWorker). */
  wsUrls: string[];
}

function password(who: Who): string {
  const p = process.env[`RT_${who.toUpperCase()}_PASSWORD`];
  if (!p) throw new Error(`RT_${who.toUpperCase()}_PASSWORD missing in .e2e.env`);
  return p;
}

/**
 * The session of each account, once logged in, for the next tests of this worker (each
 * worker its own: two processes never share a PHP session): its cookies, without any
 * page's storage. Fewer logins (faster, and fewer rate-limited ones on your GLPI).
 */
const saved = new Map<Who, Awaited<ReturnType<BrowserContext["storageState"]>>>();
/** The open contexts using a saved session, and whose: a second one of the same account logs in. */
const reusing = new Map<BrowserContext, Who>();
/** Pending async cookie snapshots per context so closeSessions awaits them before closing. */
const pendingSaves = new Map<BrowserContext, Promise<void>>();

/**
 * The cookies GLPI sets later in a context using the saved session go into the saved
 * session too: the WebSocket token's cookie (SessionToken.php) belongs to the PHP session,
 * and GLPI sends a new one, when Valkey lost the old one (resilience.spec.ts), only to the
 * browser that asked: the next tests would keep connecting with the old one.
 */
function follow(context: BrowserContext): void {
  let saving = Promise.resolve();
  pendingSaves.set(context, saving);
  context.on("response", (r) => {
    if (!reusing.has(context)) return;
    saving = saving
      .then(async () => {
        if (!(await r.headerValue("set-cookie"))) return;
        const cookies = await context.cookies();
        const who = reusing.get(context);
        if (who) saved.set(who, { cookies, origins: [] });
      })
      .catch(() => {}); // context closed meanwhile
    pendingSaves.set(context, saving);
  });
}

/**
 * Logs a test account in, in its own isolated browser context (`options`: its timezone...).
 *
 * Reuses the account's session saved by an earlier test of the worker when it is still
 * valid (GLPI shows its user menu, not the login form), else logs in and saves the new
 * one. `fresh: true` always logs in and saves nothing: for the tests that end their
 * session (logout) or check logging in; useProfile() forgets the saved session it
 * changes. A second session of the same account in a test is a real login too.
 */
export async function login(browser: Browser, who: Who, options: BrowserContextOptions & { fresh?: boolean } = {}): Promise<Session> {
  const { fresh = false, ...contextOptions } = options;
  const state = fresh || [...reusing.values()].includes(who) ? undefined : saved.get(who);
  const context = await browser.newContext(state ? { ...contextOptions, storageState: state } : contextOptions);
  open.add(context);
  if (state) reusing.set(context, who);
  follow(context);
  context.on("close", () => {
    open.delete(context);
    reusing.delete(context);
    pendingSaves.delete(context);
  });
  watchBrowser(context, who);
  await context.addInitScript(() =>
    document.addEventListener("securitypolicyviolation", (e) =>
      console.error(`CSP violation: ${e.effectiveDirective}, blocked ${e.blockedURI || "(inline)"} in ${e.sourceFile}:${e.lineNumber} ${e.sample}`),
    ),
  );
  const frames: Session["frames"] = [];
  const sent: Session["sent"] = [];
  const wsUrls: string[] = [];
  let mainPage: Page | null = null;
  await context.exposeBinding("__glpiRtTap", ({ page: src }, kind: "in" | "out" | "open", payload: string) => {
    if (src !== mainPage) return;
    if (kind === "open") {
      wsUrls.push(payload);
      return;
    }
    try {
      (kind === "in" ? frames : sent).push(JSON.parse(payload));
    } catch {
      /* not JSON */
    }
  });
  await context.addInitScript(() => {
    const OrigSW = (window as any).SharedWorker;
    if (typeof OrigSW !== "function") return;
    (window as any).SharedWorker = function WrappedSharedWorker(url: string, opts?: unknown) {
      const worker = new OrigSW(url, opts);
      const port = worker.port;
      const origPost = port.postMessage.bind(port);
      port.postMessage = (msg: any, ...rest: unknown[]) => {
        try {
          if (msg?.type === "open" && typeof msg.url === "string") (window as any).__glpiRtTap?.("open", msg.url);
          else if (msg?.type === "send" && typeof msg.text === "string") (window as any).__glpiRtTap?.("out", msg.text);
        } catch {
          /* ignore */
        }
        return origPost(msg, ...rest);
      };
      port.addEventListener("message", (ev: MessageEvent<any>) => {
        if (ev.data?.type === "message" && typeof ev.data.text === "string") {
          try {
            (window as any).__glpiRtTap?.("in", ev.data.text);
          } catch {
            /* ignore */
          }
        }
      });
      return worker;
    };
    (window as any).SharedWorker.prototype = OrigSW.prototype;
  });
  const page = await focusedPage(context);
  mainPage = page;
  page.on("websocket", (ws) => {
    wsUrls.push(ws.url());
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
  if (state) {
    await goto(page, "/");
    await page.waitForLoadState();
    // Still valid: GLPI's user menu is there. Else (expired, ended): log in again.
    if ((await page.locator("#login_name").count()) === 0 && (await page.locator("header .avatar").count()) > 0) {
      return { who, context, page, frames, sent, wsUrls };
    }
    saved.delete(who);
    reusing.delete(context);
  }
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
  if (!fresh && !saved.has(who)) {
    saved.set(who, { cookies: (await context.storageState()).cookies, origins: [] });
    reusing.set(context, who);
  }
  return { who, context, page, frames, sent, wsUrls };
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

/**
 * Switches the active GLPI profile (the account must have it). The session keeps it: a
 * saved one is forgotten (see login()), the next test logs in again.
 */
export async function useProfile(s: Session, name: string): Promise<void> {
  if (reusing.delete(s.context)) saved.delete(s.who);
  const button = s.page.locator("form[action$='/Session/ChangeProfile'] button", { hasText: name }).first();
  await expect(button, `rt-${s.who} must have the ${name} profile`).toHaveCount(1);
  await Promise.all([s.page.waitForEvent("load"), button.evaluate((b: HTMLButtonElement) => b.form!.submit())]);
  await expect(s.page.locator("body")).toContainText(name);
}

/**
 * GLPI 12 asks for the password again before sensitive pages (profiles, for instance):
 * answers it when the page asks. GLPI 11 never does.
 */
export async function confirmIdentity(s: Session): Promise<void> {
  if (!new URL(s.page.url()).pathname.includes("/ReAuth/")) return;
  await s.page.locator("input[type=password]").fill(password(s.who));
  await Promise.all([s.page.waitForEvent("load"), s.page.locator("form button[type=submit]", { hasText: /Verify|Vérifier/ }).click()]);
  await expect(s.page).not.toHaveURL(/\/ReAuth\//);
}

/** Opens a ticket; returns the HTTP status of the page. */
export async function openTicket(s: Session, t: Item): Promise<number> {
  return openItem(s, "Ticket", t.id);
}

/** Test accounts must be set up as documented in e2e/README.md. */
export async function openTicketAsAllowed(s: Session, t: Item): Promise<void> {
  const status = await openTicket(s, t);
  expect(status, `rt-${s.who} must be able to open ticket ${t.id} (default profile Technician?)`).toBe(200);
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
export async function presenceSettled(s: Session, r: string): Promise<Record<string, any>> {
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
    // dispatch(): TinyMCE 6 and later (fire() is deprecated, removed in TinyMCE 9).
    ed.dispatch("input");
  }, { cls, text });
}

