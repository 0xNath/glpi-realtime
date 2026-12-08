import type { Page } from "@playwright/test";

import { expect, focusedPage, goto, login, openTicketAsAllowed, test, waitForFrame } from "./helpers.ts";

interface DiagSnapshot {
  state: string;
  transport: string;
  tabRole: string;
  activeRooms: string[];
}

async function diag(page: Page): Promise<DiagSnapshot | null> {
  return page.evaluate(() => (window as any).__glpiRealtimeDiagnostics?.snapshot?.() ?? null);
}

test("two tabs of one browser share a SharedWorker transport, elect one leader, and fail over on close", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  await openTicketAsAllowed(alice, ticket);
  await expect
    .poll(async () => {
      const s = await diag(alice.page);
      return s && s.state === "open" && s.transport === "shared-worker" && s.activeRooms.includes(ticket.room);
    }, { message: "tab 1: open over shared-worker and subscribed to ticket" })
    .toBe(true);

  const tab2 = await focusedPage(alice.context);
  try {
    const resp = await goto(tab2, `/front/ticket.form.php?id=${ticket.id}`);
    expect(resp?.status()).toBe(200);

    // Both tabs run over SharedWorker, subscribe to the ticket room, and elect one leader + one follower.
    await expect
      .poll(async () => {
        const s1 = await diag(alice.page);
        const s2 = await diag(tab2);
        if (!s1 || !s2) return "";
        if (s1.state !== "open" || s2.state !== "open") return "";
        if (s1.transport !== "shared-worker" || s2.transport !== "shared-worker") return "";
        if (!s1.activeRooms.includes(ticket.room) || !s2.activeRooms.includes(ticket.room)) return "";
        return [s1.tabRole, s2.tabRole].sort().join("+");
      }, { message: "tab 1 and tab 2: shared-worker + leader/follower roles", timeout: 15_000 })
      .toBe("follower+leader");

    // Close whichever tab currently holds leadership: the surviving tab takes over leadership
    // and stays live over the shared worker.
    const s1 = await diag(alice.page);
    const survivor = s1?.tabRole === "leader" ? tab2 : alice.page;
    const closing = s1?.tabRole === "leader" ? alice.page : tab2;
    // Dispatch pagehide/beforeunload so the closing leader releases its lease immediately.
    await closing.close({ runBeforeUnload: true });

    await expect
      .poll(async () => {
        const s = await diag(survivor);
        return s ? `${s.state}:${s.transport}:${s.tabRole}` : "";
      }, { message: "surviving tab becomes leader while staying open", timeout: 25_000 })
      .toBe("open:shared-worker:leader");

    // Verify live presence still flows to the surviving tab after failover.
    const bob = await login(browser, "bob");
    await openTicketAsAllowed(bob, ticket);
    const bobHello = await waitForFrame(bob, (f) => f.t === "hello", "bob hello");
    await expect(
      survivor.locator(`.glpi-rt-presence[data-room="${ticket.room}"] .glpi-rt-avatar[data-uid="${bobHello.user.id}"]`),
    ).toBeVisible();
    await bob.context.close();
  } finally {
    if (!tab2.isClosed()) await tab2.close();
    await alice.context.close();
  }
});
