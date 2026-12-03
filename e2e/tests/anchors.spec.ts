import { expect, glpiConsole, goto, listUrl, login, openItem, test, waitForFrame } from "./helpers.ts";

// What the client expects of GLPI's pages (client/src/glpi.ts) holds on this GLPI version:
// no feature is turned off, nothing is reported to the plugin's checks. On a GLPI whose
// pages changed, this is the test that says which feature, and where.
test("GLPI's pages hold what every feature needs: nothing reported", async ({ browser, ticket, item }) => {
  const computer = await item("computer");
  const alice = await login(browser, "alice");
  const reports: string[] = [];
  alice.page.on("request", (req) => {
    if (req.url().includes("/plugins/realtime/ajax/anchors.php")) reports.push(req.postData() ?? "");
  });

  // A ticket: presence bar, live timeline, the bell docked in the header.
  expect(await openItem(alice, "Ticket", ticket.id)).toBe(200);
  await waitForFrame(alice, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");
  await expect(alice.page.locator(".itil-timeline")).toBeVisible();
  await expect(alice.page.locator(`.glpi-rt-presence[data-room="${ticket.room}"]`)).toBeVisible();
  await expect(alice.page.locator(".glpi-rt-bell.is-docked")).toBeVisible();
  // The tickets list: rows read for presence and unread marks.
  await goto(alice.page, listUrl(ticket));
  await expect(alice.page.locator(`table.search-results tbody tr`).first()).toBeVisible();
  // An asset: the title bar for presence.
  if (computer.id) {
    expect(await openItem(alice, "Computer", computer.id)).toBe(200);
    await waitForFrame(alice, (f) => f.t === "subscribed" && f.room === computer.room, "subscribed");
    // Drawn once the item's form arrived, which is when the page is checked.
    await expect(alice.page.locator(`.glpi-rt-presence[data-room="${computer.room}"]`)).toBeVisible();
  }
  expect(reports, "features GLPI's pages broke (client/src/glpi.ts)").toEqual([]);

  // And the plugin's checks agree (disposable environment: GLPI's console).
  if (glpiConsole) {
    // Exit code 1 on any warning elsewhere: its output is read all the same.
    const stdout = await glpiConsole("plugins:realtime:check", "--format=json", "--no-web").catch((e: { stdout?: string }) => e.stdout ?? "");
    const out: { checks?: Array<{ id: string; status: string }> } = JSON.parse(stdout);
    const pages = out.checks?.find((c) => c.id === "glpi_pages");
    expect(pages?.status, JSON.stringify(pages)).toBe("ok");
  }
  await alice.context.close();
});
