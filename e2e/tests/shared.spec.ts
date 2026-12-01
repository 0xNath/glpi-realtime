import type { Page } from "@playwright/test";

import { expect, login, openAnswer, openItem, test, typeAnswer } from "./helpers.ts";

// The root entity's reading mode, for every user: no other test runs meanwhile.
test.use({ exclusive: true });

/** Administration > Entities > root entity > Realtime: sets the shared reading mode; returns the previous one. */
async function setMode(page: Page, value: string): Promise<string> {
  await page.goto("/front/entity.form.php?id=0&forcetab=" + encodeURIComponent("GlpiPlugin\\Realtime\\EntityTab$1"));
  const select = page.locator("select[name=unread_mode]");
  const before = await select.inputValue();
  await select.selectOption(value);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/plugins/realtime/front/entity.form.php")),
    page.locator("form:has(select[name=unread_mode]) button[name=save]").click(),
  ]);
  await page.goto("/front/entity.form.php?id=0&forcetab=" + encodeURIComponent("GlpiPlugin\\Realtime\\EntityTab$1"));
  await expect(page.locator("select[name=unread_mode]")).toHaveValue(value);
  return before;
}

async function unread(page: Page, id: number): Promise<number> {
  const list = await (await page.request.get("/plugins/realtime/ajax/inbox.php?read=0&full=0")).json();
  return list.items.filter((i: { key: string; is_read: boolean }) => i.key === `Ticket:${id}` && !i.is_read).length;
}

/** Bob answers the ticket both observe: Alice and Carol are told. */
async function answer(bob: Awaited<ReturnType<typeof login>>, id: number): Promise<void> {
  const text = `shared e2e ${Date.now()}`;
  await openItem(bob, "Ticket", id);
  await openAnswer(bob.page, "ITILFollowup");
  await typeAnswer(bob.page, "ITILFollowup", text);
  await bob.page.locator("#new-ITILFollowup-block button[type=submit][name=add]").click();
  await expect(bob.page.locator(".itil-timeline")).toContainText(text);
}

test("shared reading set on the entity: what Carol reads is read for Alice; per user otherwise", async ({ browser, item }) => {
  const { id } = await item("sharedTicket");
  test.skip(!id, "RT_SHARED_TICKET_ID is not set (a ticket rt-alice and rt-carol observe)");
  const [alice, bob, carol] = [await login(browser, "alice"), await login(browser, "bob"), await login(browser, "carol")];
  let before: string | null = null;
  try {
    before = await setMode(bob.page, "1"); // shared
    await answer(bob, id);
    await expect.poll(() => unread(alice.page, id), { message: "Alice is told" }).toBeGreaterThan(0);
    expect(await unread(carol.page, id), "Carol is told").toBeGreaterThan(0);
    await openItem(carol, "Ticket", id);
    await expect.poll(() => unread(alice.page, id), { message: "read by Carol: read for Alice" }).toBe(0);

    await setMode(bob.page, "0"); // each user's choice (neither chose shared)
    await answer(bob, id);
    await expect.poll(() => unread(alice.page, id)).toBeGreaterThan(0);
    await openItem(carol, "Ticket", id);
    // The item's form is there: GLPI ran the plugin's hook that reads its notifications.
    await expect(carol.page.locator(`[data-glpi-realtime-room="Ticket:${id}"]`)).toBeAttached();
    expect(await unread(alice.page, id), "per user: still unread for Alice").toBeGreaterThan(0);
    await openItem(alice, "Ticket", id);
  } finally {
    if (before !== null) await setMode(bob.page, before); // as it was
  }
});
