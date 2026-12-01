
import { login, openAnswer, openTicketAsAllowed, waitForFrame, expect, test } from "./helpers.ts";

/**
 * Posts a public followup with GLPI's own timeline form (same fields, same CSRF token),
 * without going through the rich-text editor.
 */
async function addFollowup(page: import("@playwright/test").Page, ticketId: number, text: string): Promise<number> {
  // GLPI 12 loads the followup form when its block opens.
  await openAnswer(page, "ITILFollowup");
  await expect(page.locator("#new-ITILFollowup-block form[action*='itilfollowup.form.php']")).toBeAttached();
  return page.evaluate(
    async ({ text, ticketId }) => {
      const form = document.querySelector<HTMLFormElement>("#new-ITILFollowup-block form[action*='itilfollowup.form.php']");
      if (!form) throw new Error("no followup form on the ticket page");
      const data = new FormData(form);
      data.set("itemtype", "Ticket");
      data.set("items_id", String(ticketId));
      data.set("content", text);
      data.set("is_private", "0");
      data.set("add", "1");
      const resp = await fetch(form.action, { method: "POST", body: data, credentials: "same-origin" });
      return resp.status;
    },
    { text, ticketId },
  );
}

test("a followup added by one technician appears in the other's timeline, without content in transit", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  const secret = `e2e followup ${Date.now()}`;
  expect(await addFollowup(alice.page, ticket.id, secret)).toBeLessThan(400);

  const ev = await waitForFrame(bob, (f) => f.t === "event" && f.room === ticket.room && f.kind === "followup.add", "followup.add");
  expect(ev.by.name).toMatch(/alice/i);
  expect(ev.item.type).toBe("ITILFollowup");
  expect(JSON.stringify(bob.frames)).not.toContain(secret); // no content on the WebSocket

  // Merged live from the tab GLPI renders for Bob: no reload, no "refresh" banner.
  const item = bob.page.locator(`.itil-timeline > .timeline-item[data-itemtype="ITILFollowup"][data-items-id="${ev.item.id}"]`);
  await expect(item).toContainText(secret);
  // No "refresh" banner for the followup itself (GLPI may also change the status, which
  // is announced: the first followup of a new ticket moves it to "processing").
  const banner = `.glpi-rt-updates[data-room="${ticket.room}"]`; // field changes only
  if (await bob.page.locator(banner).isVisible()) {
    await expect(bob.page.locator(banner)).not.toContainText(/suivi|followup/i);
  }

  await alice.context.close();
  await bob.context.close();
});
