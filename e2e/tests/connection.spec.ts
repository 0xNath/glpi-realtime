
import { clientState, login, openTicket, openTicketAsAllowed, useProfile, waitForFrame, expect, test } from "./helpers.ts";

test("two technicians on the same ticket are connected and subscribed", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);

  for (const s of [alice, bob]) {
    const hello = await waitForFrame(s, (f) => f.t === "hello", "hello");
    expect(hello.user.id).toBeGreaterThan(0);
    await waitForFrame(s, (f) => f.t === "subscribed" && f.room === ticket.room, `subscribed ${ticket.room}`);
    await expect.poll(() => clientState(s.page)).toBe("open");
  }
  await alice.context.close();
  await bob.context.close();
});

test("a user who cannot see the ticket gets no subscription", async ({ browser, ticket }) => {
  const carol = await login(browser, "carol");
  await useProfile(carol, "Self-Service");
  expect(await openTicket(carol, ticket), "rt-carol must NOT be able to open the test ticket").not.toBe(200);
  await waitForFrame(carol, (f) => f.t === "hello", "hello");
  // Even forcing a subscription from the browser console is refused by the server.
  await carol.page.evaluate((r) => (window as any).glpiRealtime.subscribe(r), ticket.room);
  const err = await waitForFrame(carol, (f) => f.t === "error", "error");
  expect(err.code).toBe("forbidden");
  expect(carol.frames.some((f) => f.t === "subscribed")).toBe(false);
  await carol.context.close();
});

test("logging out of GLPI revokes the WebSocket", async ({ browser, ticket }) => {
  // Its own session: the one saved for the next tests (login()) must outlive this logout.
  const alice = await login(browser, "alice", { fresh: true });
  await openTicketAsAllowed(alice, ticket);
  await waitForFrame(alice, (f) => f.t === "subscribed", "subscribed");

  // Log out from another tab of the same browser: the ticket tab keeps its socket open.
  const other = await alice.context.newPage();
  await other.goto("/front/logout.php");
  const bye = await waitForFrame(alice, (f) => f.t === "bye", "bye");
  expect(bye.reason).toBe("revoked");
  await expect.poll(() => clientState(alice.page)).toBe("revoked");
  await alice.context.close();
});
