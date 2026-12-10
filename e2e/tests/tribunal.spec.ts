import type { Browser, Page } from "@playwright/test";

import { expect, glpiConsole, goto, login, type Session, test } from "./helpers.ts";

// The SLA Tribunal's lobby is global (one per GLPI), and the tests change the plugin's
// settings: no other test runs meanwhile.
test.use({ exclusive: true });

/**
 * Roulette seeds whose loser is known (client/src/world/games/roulette.ts, players sorted by
 * id): with two players, seed 7 makes the first (lowest id) lose at the first pull, seed 1
 * the second. The test plugin rtseed imposes them (Tribunal::forced()).
 */
const SEED_FIRST_LOSES = 7;
const SEED_SECOND_LOSES = 1;

const console_ = (...args: string[]) => glpiConsole!(...args);
const force = (value: string) => console_("config:set", "--context=plugin:rtseed", "tribunal_force", value);
const assign = (on: boolean) => console_("config:set", "--context=plugin:realtime", "tribunal_assign", on ? "1" : "0");

/** An overdue ticket of the group rt-tribunal (rt-alice, rt-carol), nobody assigned. */
async function overdueTicket(): Promise<number> {
  const out = await console_("plugins:rtseed:item", "--type", "Ticket", "--name", `glpi-realtime tribunal e2e ${Date.now()}`, "--group-assign", "rt-tribunal", "--overdue");
  const id = Number(/^id=(\d+)$/m.exec(out)?.[1] ?? 0);
  expect(id, `plugins:rtseed:item: ${out}`).toBeGreaterThan(0);
  return id;
}

async function assignees(ticket: number): Promise<string> {
  const out = await console_("plugins:rtseed:item", "--assignees", `Ticket:${ticket}`);
  return /^assign=(.*)$/m.exec(out)?.[1] ?? `?? ${out}`;
}

async function userId(s: Session): Promise<number> {
  const resp = await s.page.request.get("/plugins/realtime/ajax/world.php");
  expect(resp.status()).toBe(200);
  return (await resp.json()).user.id;
}

/** Opens the hub, goes to the Tribunal with F6 and consents: in the lobby. */
async function enterAndConsent(page: Page): Promise<void> {
  await goto(page, "/plugins/realtime/front/world.php");
  await expect(page.locator(".glpi-rt-world-canvas")).toBeVisible();
  await page.keyboard.press("F6");
  const consent = page.locator(".glpi-rt-trib-panel.is-consent");
  await expect(consent).toBeVisible();
  await consent.locator(".glpi-rt-world-btn:not(.is-secondary)").click();
  await expect(page.locator(".glpi-rt-trib-panel.is-lobby")).toBeVisible();
}

/** Bell notifications of the Tribunal for the ticket, as `s` reads them. */
async function tribunalNotifications(s: Session, ticket: number): Promise<number> {
  const resp = await s.page.request.get("/plugins/realtime/ajax/inbox.php?read=1&full=0");
  expect(resp.status()).toBe(200);
  const list = await resp.json();
  return list.items.filter((i: { key: string; event: string }) => i.key === `Ticket:${ticket}` && i.event === "sla_tribunal").length;
}

/**
 * rt-alice and rt-carol (group rt-tribunal) consent in the Tribunal; a forced roulette whose
 * loser is known; the verdict shows on both; the loser accepts. Returns the sessions.
 */
async function playMatch(browser: Browser, seed: number, ticket: number, extra?: (players: Session[]) => Promise<void>) {
  await force(`roulette:${seed}`);
  const alice = await login(browser, "alice");
  const carol = await login(browser, "carol");
  const players = [alice, carol];
  const ids = new Map<Session, number>();
  for (const s of players) ids.set(s, await userId(s));
  const sorted = [...players].sort((a, b) => ids.get(a)! - ids.get(b)!);
  const loser = seed === SEED_FIRST_LOSES ? sorted[0]! : sorted[1]!;
  const winner = loser === alice ? carol : alice;

  for (const s of players) await enterAndConsent(s.page);
  await extra?.(players);

  // The match starts (5 s to gather, a 3 s countdown), the roulette plays by itself; the
  // verdict's scroll names the ticket on both sides.
  for (const s of players) {
    const verdict = s.page.locator(".glpi-rt-trib-verdict");
    await expect(verdict.locator(".glpi-rt-trib-ticket"), `${s.who}: the verdict's scroll`).toContainText(`#${ticket}`, { timeout: 40_000 });
  }
  await expect(loser.page.locator(".glpi-rt-trib-verdict.is-self")).toBeVisible();
  await expect(winner.page.locator(".glpi-rt-trib-verdict")).not.toHaveClass(/is-self/);
  await expect(winner.page.locator(".glpi-rt-trib-accept"), "only the loser may accept").toHaveCount(0);

  // The loser accepts: a tab opens on the ticket.
  const accept = loser.page.locator(".glpi-rt-trib-accept");
  await expect(accept).toBeVisible();
  const [tab] = await Promise.all([loser.context.waitForEvent("page"), accept.click()]);
  await expect(tab).toHaveURL(new RegExp(`/front/ticket\\.form\\.php\\?id=${ticket}\\b`), { timeout: 15_000 });
  await expect(loser.page.locator(".glpi-rt-trib-accept")).toHaveCount(0);
  return { alice, carol, loser, winner };
}

test.describe("SLA Tribunal", () => {
  test.skip(!glpiConsole, "forces the game and changes settings through GLPI's console (disposable environment only)");
  test.setTimeout(150_000);

  test("off by default: the verdict opens the ticket and assigns nobody", async ({ browser }) => {
    await assign(false);
    const ticket = await overdueTicket();
    try {
      const { loser } = await playMatch(browser, SEED_FIRST_LOSES, ticket);
      await expect(loser.page.locator(".glpi-rt-trib-outcome")).toContainText(/assignment is off|attribution est désactivée/i);
      expect(await assignees(ticket), "nobody assigned while tribunal_assign is off").toBe("");
    } finally {
      await force("");
      // Whatever the outcome: the ticket must not stay the group's most overdue.
      await console_("plugins:rtseed:item", "--purge", `Ticket:${ticket}`);
    }
  });

  test("with tribunal_assign on: the loser is assigned, the group told, a non-player untouched", async ({ browser }) => {
    await assign(true);
    const ticket = await overdueTicket();
    try {
      // rt-bob consents too, but shares no group with them where a ticket is overdue (he is
      // in rt-pilot with rt-alice only): he stays in the lobby.
      const bob = await login(browser, "bob");
      const { loser, winner } = await playMatch(browser, SEED_SECOND_LOSES, ticket, async () => enterAndConsent(bob.page));
      await expect(loser.page.locator(".glpi-rt-trib-outcome")).toContainText(/yours|à vous/i);
      expect(await assignees(ticket), "the loser, and only them, assigned").toBe(`rt-${loser.who}`);
      await expect.poll(() => tribunalNotifications(winner, ticket), { message: `${winner.who}: the bell's sla_tribunal notification` }).toBe(1);

      // rt-bob: still in the lobby, no verdict, no notification.
      await expect(bob.page.locator(".glpi-rt-trib-panel.is-lobby")).toBeVisible();
      await expect(bob.page.locator(".glpi-rt-trib-verdict")).toBeHidden();
      expect(await tribunalNotifications(bob, ticket)).toBe(0);
    } finally {
      await force("");
      await assign(false);
      // Whatever the outcome: the ticket must not stay the group's most overdue.
      await console_("plugins:rtseed:item", "--purge", `Ticket:${ticket}`);
    }
  });
});
