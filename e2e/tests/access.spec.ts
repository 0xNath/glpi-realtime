import type { Page } from "@playwright/test";
import { clientState, confirmIdentity, goto, login, ownItems, useProfile, waitForFrame, expect, test, type Session } from "./helpers.ts";

// Changes a profile's rights: its users' grants go (RightsWatch), whatever else runs.
test.use({ exclusive: true });

const RIGHT = "_plugin_realtime[1_0]";

/** Administration > Profiles > Self-Service > Realtime: ticks or unticks "Use", saves. */
async function setRight(s: Session, profileId: number, on: boolean): Promise<void> {
  const page = s.page;
  await openTab(s, profileId);
  const form = page.getByTestId("glpi-rt-profile");
  const box = form.locator(`input[type=checkbox][name='${RIGHT}']`);
  await expect(box).toHaveCount(1);
  await box.setChecked(on);
  await Promise.all([page.waitForEvent("load"), form.locator("button[name='update']").click()]);
  await openTab(s, profileId);
  await expect(page.getByTestId("glpi-rt-profile").locator(`input[type=checkbox][name='${RIGHT}']`)).toBeChecked({ checked: on });
}

async function openTab(s: Session, profileId: number): Promise<void> {
  const url = `/front/profile.form.php?id=${profileId}&forcetab=${encodeURIComponent("GlpiPlugin\\Realtime\\ProfileTab$1")}`;
  await goto(s.page, url);
  if (new URL(s.page.url()).pathname.includes("/ReAuth/")) {
    await confirmIdentity(s);
    await goto(s.page, url);
  }
}

async function selfServiceId(s: Session): Promise<number> {
  const page = s.page;
  await goto(page, "/front/profile.php");
  await confirmIdentity(s);
  const href = await page.locator("a[href*='profile.form.php?id=']", { hasText: /^\s*Self-Service\s*$/ }).first().getAttribute("href");
  const id = Number(/id=(\d+)/.exec(href ?? "")?.[1] ?? 0);
  expect(id, "the Self-Service profile").toBeGreaterThan(0);
  return id;
}

const hasScript = (page: Page) => page.evaluate(() => [...document.scripts].some((s) => s.src.includes("/plugins/realtime/")));

test("a profile without the right has no plugin, at once and both ways", async ({ browser }) => {
  const bob = await login(browser, "bob");
  const profile = await selfServiceId(bob);

  // rt-carol on Self-Service, connected: the right is given to every profile on install.
  const carol = await login(browser, "carol");
  await useProfile(carol, "Self-Service");
  await waitForFrame(carol, (f) => f.t === "hello", "hello");
  await expect.poll(() => clientState(carol.page)).toBe("open");

  try {
    await setRight(bob, profile, false);

    // Her next GLPI request (any) revokes her token: the server closes her connection, and
    // GLPI refuses her a new one.
    const status = await carol.page.evaluate(async () => {
      const root = (window as any).CFG_GLPI?.root_doc ?? "";
      return (await fetch(`${root}/plugins/realtime/ajax/inbox.php`, { credentials: "same-origin" })).status;
    });
    expect(status, "the bell's endpoint refuses her").toBe(403);
    await expect.poll(() => clientState(carol.page)).toBe("revoked");

    // Her next pages: no script, nothing of the plugin.
    await goto(carol.page, "/front/helpdesk.public.php");
    expect(await hasScript(carol.page)).toBe(false);
    expect(await carol.page.evaluate(() => "glpiRealtime" in window)).toBe(false);
    const page = await goto(carol.page, "/plugins/realtime/front/notifications.php");
    expect(page?.status(), "the notifications page refuses her").toBe(403);
  } finally {
    await setRight(bob, profile, true);
  }

  // Given back: her next page has the plugin again, without logging in again.
  const hello = carol.frames.length;
  await goto(carol.page, "/front/helpdesk.public.php");
  expect(await hasScript(carol.page)).toBe(true);
  await expect.poll(() => carol.frames.slice(hello).some((f) => f.t === "hello")).toBe(true);
  await expect.poll(() => clientState(carol.page)).toBe("open");

  await bob.context.close();
  await carol.context.close();
});

test("allowed_groups restricts the plugin to selected groups and immediately revokes excluded sessions", async ({ browser }) => {
  const bob = await login(browser, "bob");
  await goto(bob.page, "/plugins/realtime/front/config.php");
  const form = bob.page.locator("#glpi-rt-settings");
  await expect(form).toBeVisible();
  const pilotBox = form.locator("label.form-check", { hasText: "rt-pilot" }).locator("input[name='allowed_groups[]']").first();
  test.skip(!ownItems && (await pilotBox.count()) === 0, "rt-pilot group not seeded");

  const alice = await login(browser, "alice", { fresh: true });
  const carol = await login(browser, "carol", { fresh: true });
  await waitForFrame(alice, (f) => f.t === "hello", "alice hello");
  await waitForFrame(carol, (f) => f.t === "hello", "carol hello");
  await expect.poll(() => clientState(alice.page)).toBe("open");
  await expect.poll(() => clientState(carol.page)).toBe("open");

  try {
    // Restrict plugin to rt-pilot (contains rt-alice and rt-bob, excludes rt-carol).
    await pilotBox.setChecked(true);
    await Promise.all([bob.page.waitForEvent("load"), form.getByRole("button", { name: /^(save|enregistrer)$/i }).click()]);
    await expect(bob.page.locator("body")).toContainText(/settings saved|réglages enregistrés/i);

    // Carol's open WebSocket is immediately revoked on save; Alice stays connected.
    await expect.poll(() => clientState(carol.page), { timeout: 20_000 }).toBe("revoked");
    expect(await clientState(alice.page)).toBe("open");

    const status = await carol.page.evaluate(async () => {
      const root = (window as any).CFG_GLPI?.root_doc ?? "";
      return (await fetch(`${root}/plugins/realtime/ajax/inbox.php`, { credentials: "same-origin" })).status;
    });
    expect(status, "excluded user gets 403 from ajax/inbox.php").toBe(403);

    await goto(carol.page, "/front/central.php");
    expect(await hasScript(carol.page), "excluded user gets no plugin script").toBe(false);
  } finally {
    await goto(bob.page, "/plugins/realtime/front/config.php");
    const resetForm = bob.page.locator("#glpi-rt-settings");
    await expect(resetForm).toBeVisible();
    const boxes = resetForm.locator("input[name='allowed_groups[]']:checked");
    const count = await boxes.count();
    for (let i = 0; i < count; i++) {
      await boxes.nth(0).setChecked(false);
    }
    await Promise.all([bob.page.waitForEvent("load"), resetForm.getByRole("button", { name: /^(save|enregistrer)$/i }).click()]);
    await expect(bob.page.locator("body")).toContainText(/settings saved|réglages enregistrés/i);
  }

  // Once group restriction is removed, Carol regains the plugin on her next page load.
  const helloBefore = carol.frames.length;
  await goto(carol.page, "/front/central.php");
  expect(await hasScript(carol.page)).toBe(true);
  await expect.poll(() => carol.frames.slice(helloBefore).some((f) => f.t === "hello")).toBe(true);
  await expect.poll(() => clientState(carol.page)).toBe("open");
});
