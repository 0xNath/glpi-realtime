import { expect, listUrl, login, openAnswer, openItem, test, typeAnswer } from "./helpers.ts";

test("what others added since my last visit: the list's row in bold, the timeline marked once", async ({ browser, item }) => {
  const ticket = await item("aliceTicket");
  test.skip(!ticket.id, "RT_SLA_TICKET_ID is not set (a ticket assigned to rt-alice)");
  const id = ticket.id;
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  // Alice has seen it as it is now, then went to her list of tickets (a tab left on the
  // ticket would show Bob's answer live: read, then).
  await openItem(alice, "Ticket", id);
  await alice.page.goto(listUrl(ticket));
  const row = alice.page.locator(`table.search-results tbody tr:has(input[name="item[Ticket][${id}]"])`);
  await expect(row).not.toHaveClass(/glpi-rt-row-unread/);

  // Bob answers.
  const text = `unread e2e ${Date.now()}`;
  await openItem(bob, "Ticket", id);
  await openAnswer(bob.page, "ITILFollowup");
  await typeAnswer(bob.page, "ITILFollowup", text);
  await bob.page.locator("#new-ITILFollowup-block button[type=submit][name=add]").click();
  await expect(bob.page.locator(".itil-timeline")).toContainText(text);

  // Her list: that row stands out at once (her bell was told), and after a reload.
  await expect(row).toHaveClass(/glpi-rt-row-unread/);
  await alice.page.reload();
  await expect(row).toHaveClass(/glpi-rt-row-unread/);
  await expect(row.locator(".glpi-rt-row-dot")).toHaveAttribute("aria-label", /Unread notifications|Notifications non lues/);

  // Her visit: Bob's followup is marked, below the line where she stopped reading.
  await openItem(alice, "Ticket", id);
  const followup = alice.page.locator(".itil-timeline .timeline-item.glpi-rt-unread", { hasText: text });
  await expect(followup).toHaveCount(1);
  await expect(alice.page.locator(".glpi-rt-unread-line")).toHaveCount(1);
  await expect(alice.page.locator(".glpi-rt-unread-line")).toHaveText(/New since your last visit|Nouveau depuis votre dernière visite/);

  // Seen: nothing marked the next time, and the row is plain again.
  await openItem(alice, "Ticket", id);
  await expect(alice.page.locator(".itil-timeline")).toContainText(text);
  await expect(alice.page.locator(".glpi-rt-unread, .glpi-rt-unread-line")).toHaveCount(0);
  await alice.page.goto(listUrl(ticket));
  await expect(alice.page.locator(`table.search-results tbody tr:has(input[name="item[Ticket][${id}]"])`)).not.toHaveClass(/glpi-rt-row-unread/);
});

test("what I saw arrive live is not new at my next visit", async ({ browser, item }) => {
  const ticket = await item("aliceTicket");
  test.skip(!ticket.id, "RT_SLA_TICKET_ID is not set (a ticket assigned to rt-alice)");
  const id = ticket.id;
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openItem(alice, "Ticket", id);
  // Bob answers while Alice has the ticket open: it appears in her timeline, live.
  const text = `live e2e ${Date.now()}`;
  await openItem(bob, "Ticket", id);
  await openAnswer(bob.page, "ITILFollowup");
  await typeAnswer(bob.page, "ITILFollowup", text);
  await bob.page.locator("#new-ITILFollowup-block button[type=submit][name=add]").click();
  await expect(alice.page.locator(".itil-timeline")).toContainText(text, { timeout: 15_000 });
  // Her next visit: nothing to mark (she saw it).
  await openItem(alice, "Ticket", id);
  await expect(alice.page.locator(".itil-timeline")).toContainText(text);
  await expect(alice.page.locator(".glpi-rt-unread, .glpi-rt-unread-line")).toHaveCount(0);
});
