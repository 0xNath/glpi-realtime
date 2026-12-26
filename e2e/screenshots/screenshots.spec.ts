import { fileURLToPath } from "node:url";

import type { Locator, Page } from "@playwright/test";

import {
  closeAnswer,
  confirmIdentity,
  expect,
  glpiConsole,
  goto,
  type Item,
  login,
  openAnswer,
  openTicketAsAllowed,
  type Session,
  setTabVisible,
  test,
  typeAnswer,
  waitForFrame,
} from "../tests/helpers.ts";

// The items of e2e/env/up.sh, named for the showcase screenshots (not the tests' own items).
const ticket: Item = { itemtype: "Ticket", id: Number(process.env.RT_TICKET_ID), room: `Ticket:${process.env.RT_TICKET_ID}` };
const assignTicketId = Number(process.env.RT_ASSIGN_TICKET_ID ?? 0);
const solutionTicket: Item = {
  itemtype: "Ticket",
  id: Number(process.env.RT_SOLUTION_TICKET_ID ?? 0),
  room: `Ticket:${process.env.RT_SOLUTION_TICKET_ID ?? 0}`,
};
const slaTicketId = Number(process.env.RT_SLA_TICKET_ID ?? 0);
const notifyTicketId = Number(process.env.RT_NOTIFY_TICKET_ID ?? 0);
const sharedTicketId = Number(process.env.RT_SHARED_TICKET_ID ?? 0);
const items = { computer: Number(process.env.RT_COMPUTER_ID ?? 0) };

const out = (name: string) => fileURLToPath(new URL(`../../docs/img/${name}.png`, import.meta.url));

/** A screenshot of the region around elements, with configurable margins, inside the viewport. */
async function shoot(
  page: Page,
  name: string,
  around: Locator[],
  margin: number | { top?: number; right?: number; bottom?: number; left?: number } = 24,
  minHeight = 0,
) {
  const m =
    typeof margin === "number"
      ? { top: margin, right: margin, bottom: margin, left: margin }
      : { top: margin.top ?? 24, right: margin.right ?? 24, bottom: margin.bottom ?? 24, left: margin.left ?? 24 };
  const boxes = (await Promise.all(around.map((l) => l.first().boundingBox()))).filter((b) => b) as {
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
  expect(boxes.length, `${name}: expected bounding boxes for screenshot targets`).toBeGreaterThan(0);
  const vp = page.viewportSize()!;
  const x = Math.max(0, Math.min(...boxes.map((b) => b.x)) - m.left);
  const y = Math.max(0, Math.min(...boxes.map((b) => b.y)) - m.top);
  const right = Math.min(vp.width, Math.max(...boxes.map((b) => b.x + b.width)) + m.right);
  const bottom = Math.min(vp.height, Math.max(Math.max(...boxes.map((b) => b.y + b.height)) + m.bottom, y + minHeight));
  await page.mouse.move(0, vp.height - 1); // no stray hover
  await page.screenshot({ path: out(name), clip: { x, y, width: right - x, height: bottom - y } });
}

/** Updates fields on a seeded GLPI item through its standard form POST (keeps CSRF + ConcurrencyGuard intact). */
async function updateItem(page: Page, itemtype: "ticket" | "computer" | "group", id: number, fields: Record<string, string>) {
  if (!id) return;
  await goto(page, `/front/${itemtype}.form.php?id=${id}`);
  const formSel = itemtype === "ticket" ? "#itil-form" : `form:has(input[name='id'][value='${id}']):has([name='update'])`;
  await expect(page.locator(formSel).first()).toBeAttached();
  const status = await page.evaluate(
    async ({ formSel, fields }) => {
      const form = document.querySelector<HTMLFormElement>(formSel);
      if (!form) throw new Error(`form not found: ${formSel}`);
      const body = new FormData(form);
      for (const [k, v] of Object.entries(fields)) body.set(k, v);
      body.set("update", "1");
      const resp = await fetch(form.action, { method: "POST", body, credentials: "same-origin" });
      return resp.status;
    },
    { formSel, fields },
  );
  expect(status, `update ${itemtype} #${id}`).toBeLessThan(400);
}

/** Switches a user's GLPI theme palette and returns the previous palette key. */
async function setPalette(s: Session, palette: string): Promise<string> {
  const { page } = s;
  await goto(page, "/front/preference.php?forcetab=Config$1");
  await confirmIdentity(s);
  const select = page.locator("select[name='palette']");
  await select.waitFor({ state: "attached" });
  const before = await select.evaluate((el: HTMLSelectElement, next) => {
    const prev = el.value;
    el.value = next;
    return prev;
  }, palette);
  const [resp] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/front/preference.php")),
    select.evaluate((el: HTMLSelectElement) => el.form!.querySelector<HTMLButtonElement>("button[name='update']")!.click()),
  ]);
  expect(resp.status(), `setPalette(${palette}): HTTP ${resp.status()}`).toBeLessThan(400);
  await page.waitForLoadState();
  return before;
}

/** Submits a followup on the currently open ticket and waits for it to appear in the sender's timeline. */
async function submitFollowup(page: Page, text: string) {
  await openAnswer(page, "ITILFollowup");
  await typeAnswer(page, "ITILFollowup", text);
  await page.locator("#new-ITILFollowup-block button[type=submit][name=add]").click();
  await expect(page.locator(".itil-timeline")).toContainText(text, { timeout: 20_000 });
}

/** Draws a crisp terminal-style printer status card as a PNG data URL for the shared draft screenshot. */
async function buildDiagnosticCardPng(page: Page): Promise<string> {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 440;
    canvas.height = 112;
    const ctx = canvas.getContext("2d")!;

    // Dark slate card background with rounded corners.
    const r = 10;
    ctx.fillStyle = "#111827";
    ctx.beginPath();
    ctx.moveTo(r, 0);
    ctx.lineTo(canvas.width - r, 0);
    ctx.quadraticCurveTo(canvas.width, 0, canvas.width, r);
    ctx.lineTo(canvas.width, canvas.height - r);
    ctx.quadraticCurveTo(canvas.width, canvas.height, canvas.width - r, canvas.height);
    ctx.lineTo(r, canvas.height);
    ctx.quadraticCurveTo(0, canvas.height, 0, canvas.height - r);
    ctx.lineTo(0, r);
    ctx.quadraticCurveTo(0, 0, r, 0);
    ctx.closePath();
    ctx.fill();

    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Header bar
    ctx.fillStyle = "#22c55e";
    ctx.beginPath();
    ctx.arc(22, 26, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 13px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText("PRN-FL2-XEROX  (10.20.4.12)", 36, 30);

    // Green ONLINE pill
    ctx.fillStyle = "#14532d";
    ctx.fillRect(352, 14, 72, 22);
    ctx.fillStyle = "#86efac";
    ctx.font = "bold 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText("ONLINE", 366, 29);

    // Divider
    ctx.strokeStyle = "#1f2937";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(16, 46);
    ctx.lineTo(canvas.width - 16, 46);
    ctx.stroke();

    // Telemetry lines
    ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillStyle = "#94a3b8";
    ctx.fillText("Spooler:", 18, 69);
    ctx.fillStyle = "#e2e8f0";
    ctx.fillText("cupsd active  |  IPP/9100 RTT 1.4 ms", 86, 69);

    ctx.fillStyle = "#94a3b8";
    ctx.fillText("Queue:", 18, 93);
    ctx.fillStyle = "#93c5fd";
    ctx.fillText("3 held invoice jobs resumed  (0 errors)", 86, 93);

    return canvas.toDataURL("image/png");
  });
}

test.describe.configure({ mode: "serial" });

test("prepare realistic showcase items", async ({ browser }) => {
  const bob = await login(browser, "bob");

  // Update secondary items first so the SLA ticket (#4) and mentioned ticket (#1) sort at the top of the bell.
  await updateItem(bob.page, "ticket", sharedTicketId, {
    name: "Quarterly security audit access review",
    content: "<p>Verify active administrator accounts and revoke unused VPN certificates ahead of Q4 compliance review.</p>",
  });
  await updateItem(bob.page, "ticket", solutionTicket.id, {
    name: "Shared mailbox quota full for Finance",
    content: "<p>Incoming messages to finance@acme.internal are bouncing after reaching the 50 GB mailbox limit.</p>",
  });
  await updateItem(bob.page, "ticket", notifyTicketId, {
    name: "Production firewall rule change for SAP connector",
    content: "<p>Open outbound TCP/3300 from app-eu-01 to sap-gw.partner.net for nightly invoice sync.</p>",
  });
  await updateItem(bob.page, "ticket", assignTicketId, {
    name: "VPN authentication failing for remote sales team",
    content: "<p>Several remote reps report MFA timeout errors when connecting to the corporate VPN gateway.</p>",
  });
  await updateItem(bob.page, "ticket", ticket.id, {
    name: "2nd floor color printer offline since 08:30",
    content:
      "<p>The Xerox WorkCentre on the 2nd floor stopped accepting print jobs after this morning's power blip. Accounting cannot print customer invoices.</p>",
  });

  // Advance to the next wall-clock second so the high-priority SLA ticket sorts cleanly above older items.
  const prevSec = Math.floor(Date.now() / 1000);
  await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(prevSec);
  await updateItem(bob.page, "ticket", slaTicketId, {
    name: "ERP checkout latency spike on prod-db-02",
    content: "<p>Order checkout queries are taking 8–12 seconds since 09:15 UTC; SLA resolution deadline approaching.</p>",
    urgency: "5",
    impact: "4",
    priority: "5",
  });
  await updateItem(bob.page, "computer", items.computer, {
    name: "SRV-APP-PROD-04",
    serial: "DL380G11-FR-88412",
    comment: "Primary application node — Rack B3, Datacenter Paris",
  });

  // Rename seeded pilot group for clean display in Setup > Plugins > Realtime.
  await goto(bob.page, "/plugins/realtime/front/config.php");
  const pilotId = await bob.page.evaluate(() => {
    for (const label of document.querySelectorAll("#glpi-rt-group-list label")) {
      if (/\brt-pilot\b/i.test(label.textContent ?? "")) {
        const input = label.querySelector<HTMLInputElement>("input[name='allowed_groups[]']");
        return input ? Number(input.value) : 0;
      }
    }
    return 0;
  });
  if (pilotId > 0) {
    await goto(bob.page, `/front/group.form.php?id=${pilotId}`);
    await confirmIdentity(bob);
    await updateItem(bob.page, "group", pilotId, { name: "IT Support (Pilot)" });
  }
});

test("presence, user card, fields lock, and collaborative draft with pasted image", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  const carol = await login(browser, "carol");

  for (const s of [alice, carol, bob]) await openTicketAsAllowed(s, ticket);
  const aliceId = (await waitForFrame(alice, (f) => f.t === "hello", "alice hello")).user.id;
  const carolId = (await waitForFrame(carol, (f) => f.t === "hello", "carol hello")).user.id;
  await waitForFrame(bob, (f) => f.t === "presence" && f.room === ticket.room && f.users.length >= 3, "three people");

  const bar = bob.page.locator(`.glpi-rt-presence[data-room="${ticket.room}"]`);
  const aliceAvatar = bar.locator(`.glpi-rt-avatar[data-uid="${aliceId}"]`);
  const carolAvatar = bar.locator(`.glpi-rt-avatar[data-uid="${carolId}"]`);
  await expect(aliceAvatar).toHaveClass(/is-active/);
  await expect(carolAvatar).toHaveClass(/is-active/);
  await expect(bar.locator(".glpi-rt-status")).toHaveClass(/is-live/);

  // Put Carol in background so both active (green ring) and idle (grey ring) states appear together.
  await setTabVisible(carol.page, false);
  await expect(carolAvatar).toHaveClass(/is-inactive/);

  // Hover Alice's avatar to display GLPI's native user info card popover.
  const card = bob.page.locator(".popover.glpi-rt-card");
  await expect(async () => {
    await bob.page.mouse.move(5, 815);
    await aliceAvatar.hover();
    await expect(card.locator(".user-info-card")).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
  await expect(card).toHaveCSS("opacity", "1");
  await bob.page.screenshot({ path: out("presence"), clip: { x: 0, y: 0, width: 1360, height: 370 } });

  // Alice focuses a field and goes inactive: Bob sees the exclusive fields lock banner with "Take over".
  await bob.page.mouse.move(0, 819);
  await expect(card).toHaveCount(0);
  await alice.page.locator("#itil-form select, #itil-form input:not([type=hidden])").first().focus();
  await expect(bob.page.locator(".glpi-rt-editor")).toContainText(/alice/i);
  await expect(aliceAvatar).toHaveClass(/is-editing/);
  await setTabVisible(alice.page, false);
  await expect(bob.page.locator(".glpi-rt-editor").getByRole("button", { name: /take over|prendre la main/i })).toBeVisible();
  await shoot(
    bob.page,
    "fields-lock",
    [bob.page.locator(".glpi-rt-editor"), bob.page.locator(".itil-timeline"), bob.page.locator("#itil-form .accordion-item").first()],
    16,
  );

  // Release Alice's lock cleanly before capturing the collaborative draft.
  const releaseBtn = alice.page.locator(".glpi-rt-editor.is-mine .glpi-rt-editor-release");
  if ((await releaseBtn.count()) > 0 && (await releaseBtn.isVisible())) {
    await releaseBtn.click();
  }
  await alice.context.close();
  await expect(bob.page.locator(".glpi-rt-editor")).toBeHidden();

  // Carol returns active and drafts a followup containing formatted text + a pasted diagnostic image.
  await setTabVisible(carol.page, true);
  await openAnswer(carol.page, "ITILFollowup");
  await expect
    .poll(() =>
      carol.page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']");
        return !!(area && (window as any).tinymce?.get(area.id)?.initialized);
      }),
    )
    .toBe(true);

  const diagPngUrl = await buildDiagnosticCardPng(carol.page);
  const draftHtml =
    `<p>The Xerox WorkCentre on the 2nd floor is back online after restarting the print spooler. ` +
    `All 3 held Accounting invoice jobs are printing now:</p>` +
    `<p><img src="${diagPngUrl}" alt="Printer diagnostic status" style="max-width:100%;height:auto;border-radius:6px"></p>`;
  await carol.page.evaluate((html) => {
    const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']")!;
    const ed = (window as any).tinymce.get(area.id);
    ed.setContent(html);
    ed.dispatch("input");
  }, draftHtml);

  const putOk = await waitForFrame(
    carol,
    (f) => f.t === "draft_image_ok" && f.room === ticket.room && f.kind === "followup",
    "carol draft_image_ok",
  );

  const placeholder = bob.page.locator(".itil-timeline > .glpi-rt-composing:not(.glpi-rt-draft-left)");
  await expect(placeholder).toContainText(/carol/i);
  await placeholder.getByRole("button", { name: /join|rejoindre/i }).click();
  await waitForFrame(
    bob,
    (f) => f.t === "draft_image" && f.room === ticket.room && f.image_id === putOk.image_id && f.mime === "image/png",
    "bob draft_image",
  );
  const frame = placeholder.locator("iframe[sandbox]");
  await expect(frame).toHaveAttribute("srcdoc", /Xerox WorkCentre/);
  await expect(frame).toHaveAttribute("srcdoc", /data:image\/png;base64,/);
  await expect(placeholder.getByRole("button", { name: /request hand|demander la main/i })).toBeVisible();
  await placeholder.scrollIntoViewIfNeeded();
  // Ensure the sandboxed iframe finishes painting its embedded image before capture.
  await expect
    .poll(() =>
      frame.evaluate((el) => {
        const img = (el as HTMLIFrameElement).contentDocument?.querySelector("img");
        return !img || (img.complete && img.naturalWidth > 0);
      }),
    )
    .toBe(true);
  await bob.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await shoot(bob.page, "draft", [placeholder], { top: 12, right: 24, bottom: 12, left: 24 });
  await closeAnswer(carol.page, "ITILFollowup");
  await expect(placeholder).toHaveCount(0);
});

test("bell panel with queues, mention, SLA alert, assume, and quick search", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  const aliceId = (await waitForFrame(alice, (f) => f.t === "hello", "alice hello")).user.id;

  // Add a fresh realistic update on the high-priority SLA ticket (#4) so it appears right below #1's mention.
  const slaTicket: Item = { itemtype: "Ticket", id: slaTicketId, room: `Ticket:${slaTicketId}` };
  await openTicketAsAllowed(bob, slaTicket);
  await submitFollowup(bob.page, "Isolated slow checkout query on prod-db-02; preparing index migration before SLA deadline.");
  const afterSlaSec = Math.floor(Date.now() / 1000);
  await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(afterSlaSec);

  // Bob mentions Alice in a followup on Ticket #1.
  await openTicketAsAllowed(bob, ticket);
  await openAnswer(bob.page, "ITILFollowup");
  await expect
    .poll(() =>
      bob.page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']");
        return !!(area && (window as any).tinymce?.get(area.id)?.initialized);
      }),
    )
    .toBe(true);
  await bob.page.evaluate((uid) => {
    const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']")!;
    (window as any).tinymce
      .get(area.id)
      .setContent(`<p><span data-user-mention="true" data-user-id="${uid}">@Alice Martin</span> could you confirm the Accounting test page printed cleanly?</p>`);
  }, aliceId);
  const fromIdx = alice.frames.length;
  await bob.page.locator("#new-ITILFollowup-block button[type=submit][name=add]").click();
  await expect
    .poll(() => alice.frames.slice(fromIdx).some((f) => f.t === "notification" && JSON.stringify(f).includes("mentioned")), {
      message: "alice received fresh mention notification",
    })
    .toBe(true);

  // Open the bell panel and reveal the quick-search bar so all upgraded controls are showcased.
  await alice.page.locator(".glpi-rt-bell-button").click();
  const panel = alice.page.locator(".glpi-rt-bell-panel");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".glpi-rt-n").first()).toContainText(/mentioned|mentionné/i);
  await expect(panel.locator(`.glpi-rt-n[data-key="Ticket:${slaTicketId}"]`)).toContainText(/Time to resolve soon/i);
  await panel.locator(".glpi-rt-search-toggle").click();
  await expect(panel.locator(".glpi-rt-bell-search")).toBeVisible();
  // Remove input focus ring before capture so the panel looks clean.
  await alice.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await shoot(alice.page, "bell", [panel, alice.page.locator(".glpi-rt-bell-button")], 24);
});

test("full notifications history page in GLPI dark theme", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const previousPalette = await setPalette(alice, "auror_dark");
  try {
    await alice.page.setViewportSize({ width: 1520, height: 740 });
    await goto(alice.page, "/plugins/realtime/front/notifications.php");
    await expect(alice.page.locator(".glpi-rt-page .glpi-rt-tabs")).toBeVisible();
    await expect(alice.page.locator(".glpi-rt-page tbody tr")).not.toHaveCount(0);

    // Select two rows to highlight the batch "Mark selected read (2)" action button.
    const boxes = alice.page.locator(".glpi-rt-page tbody input[data-select-key]");
    await expect(boxes.nth(1)).toBeVisible();
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    await expect(alice.page.locator(".glpi-rt-mark-selected")).toBeVisible();

    await alice.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await alice.page.mouse.move(0, 739);
    await alice.page.screenshot({ path: out("notifications-dark"), clip: { x: 0, y: 0, width: 1520, height: 700 } });
  } finally {
    await setPalette(alice, previousPalette || "auror");
  }
});

test("live timeline with unread divider and floating jump pill", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  const carol = await login(browser, "carol");

  // Populate Ticket #3 with realistic prior followups so the timeline spans beyond one viewport.
  await openTicketAsAllowed(bob, solutionTicket);
  await openTicketAsAllowed(carol, solutionTicket);
  const priorText =
    "Enabled auto-expanding archiving and triggered the Managed Folder Assistant so quota usage recalculates immediately.";
  if (!(await bob.page.locator(".itil-timeline").textContent())?.includes(priorText)) {
    await submitFollowup(
      bob.page,
      "Checked Exchange admin center — the Finance shared mailbox is at 49.98 GB / 50 GB. Auto-expanding archive was not enabled yet.",
    );
    await submitFollowup(
      carol.page,
      "Exported 2023–2024 archived invoice attachments (11.4 GB) to the cold compliance share after confirming with the Finance lead.",
    );
    await submitFollowup(bob.page, priorText);
  }

  // Alice visits Ticket #3 (marks existing entries read), then leaves for the dashboard.
  await openTicketAsAllowed(alice, solutionTicket);
  await expect(alice.page.locator(".itil-timeline")).toContainText("Managed Folder Assistant");
  await goto(alice.page, "/front/central.php");

  // While Alice is away, Bob adds two concise unread followups so the first is completely visible
  // above GLPI's footer while the second buffers the viewport fold for the live jump pill.
  const unreadText = "Quota usage dropped to 38.4 GB and queued bounces have been redelivered. Monitoring inbound mail for the next hour.";
  await submitFollowup(bob.page, unreadText);
  await submitFollowup(
    bob.page,
    "Verified SPF/DKIM delivery logs for external vendors — all deferred invoices cleared the retry queue cleanly.",
  );

  // Alice returns to Ticket #3: sees the "New since your last visit" divider + unread highlight.
  await alice.page.setViewportSize({ width: 1360, height: 680 });
  await openTicketAsAllowed(alice, solutionTicket);
  await waitForFrame(alice, (f) => f.t === "subscribed" && f.room === solutionTicket.room, "alice subscribed");
  const unreadLine = alice.page.locator(".glpi-rt-unread-line");
  await expect(unreadLine).toBeVisible();
  const unreadCards = alice.page.locator(".timeline-item.glpi-rt-unread");
  await expect(unreadCards).toHaveCount(2);
  await expect(unreadCards.first()).toContainText("38.4 GB");

  // Position the scroll so the previous read followup, the "New since your last visit" divider,
  // and the first unread followup sit cleanly above the footer, while the second unread followup
  // reaches the viewport fold so Carol's live arrival lands below the fold and shows "New entry ↓".
  await alice.page.evaluate(() => {
    const unread = document.querySelectorAll<HTMLElement>(".timeline-item.glpi-rt-unread");
    const lastUnread = unread[unread.length - 1];
    if (!lastUnread) return;
    let scroller: HTMLElement | null = lastUnread.parentElement;
    while (scroller && scroller !== document.documentElement) {
      const oy = getComputedStyle(scroller).overflowY;
      if ((oy === "auto" || oy === "scroll") && scroller.scrollHeight > scroller.clientHeight + 4) break;
      scroller = scroller.parentElement;
    }
    const rect = lastUnread.getBoundingClientRect();
    const delta = rect.bottom - (window.innerHeight + 10);
    if (scroller && scroller !== document.documentElement) scroller.scrollTop += delta;
    else window.scrollBy(0, delta);
  });

  // Carol submits another followup live while Alice is viewing; it lands below the fold and
  // triggers the floating "New entry ↓" jump pill.
  const beforeCount = await alice.page.locator(".itil-timeline .timeline-item").count();
  const liveText = "Finance team confirmed incoming external invoices are arriving normally again. Ready to propose the solution.";
  await submitFollowup(carol.page, liveText);
  await expect(alice.page.locator(".itil-timeline .timeline-item")).toHaveCount(beforeCount + 1, { timeout: 15_000 });

  const jumpPill = alice.page.locator(".glpi-rt-jump-live:not([hidden])");
  await expect(jumpPill).toBeVisible({ timeout: 10_000 });

  const timeline = alice.page.locator(".itil-timeline");
  const tlBox = (await timeline.boundingBox())!;
  const lineBox = (await unreadLine.boundingBox())!;
  const pillBox = (await jumpPill.boundingBox())!;
  // Start the clip cleanly at the read card immediately preceding the unread divider.
  const prevTop = await alice.page.evaluate(() => {
    const line = document.querySelector(".glpi-rt-unread-line");
    const prev = line?.previousElementSibling as HTMLElement | null;
    return prev ? prev.getBoundingClientRect().top : null;
  });
  await alice.page.mouse.move(0, 679);
  const clipX = Math.max(0, Math.floor(Math.min(tlBox.x - 16, pillBox.x - 24)));
  const clipRight = Math.min(1360, Math.ceil(Math.max(tlBox.x + tlBox.width + 16, pillBox.x + pillBox.width + 24)));
  const clipY = Math.max(64, Math.floor((prevTop ?? lineBox.y - 180) - 10));
  await alice.page.screenshot({
    path: out("timeline-live"),
    clip: { x: clipX, y: clipY, width: clipRight - clipX, height: 680 - clipY },
  });
});

test("ticket search list with per-row presence avatars, composing badge, and unread dots", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  const carol = await login(browser, "carol");

  // Bob is active & composing a followup on Ticket #1 (green ring + pencil mini-badge).
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "bob subscribed");
  await openAnswer(bob.page, "ITILFollowup");

  // Carol is on Ticket #1 in a background tab (grey idle ring).
  await openTicketAsAllowed(carol, ticket);
  await waitForFrame(carol, (f) => f.t === "subscribed" && f.room === ticket.room, "carol subscribed");
  await setTabVisible(carol.page, false);

  await goto(alice.page, "/front/ticket.php");
  await expect(alice.page.locator(".glpi-rt-row-presence .glpi-rt-mini.is-composing .glpi-rt-avatar-badge")).toBeVisible({
    timeout: 15_000,
  });
  await expect(alice.page.locator(".glpi-rt-row-presence .glpi-rt-mini.is-inactive")).toBeVisible({ timeout: 15_000 });
  await shoot(alice.page, "list", [alice.page.locator("table.search-results")], { top: 4, right: 16, bottom: 16, left: 16 });

  await closeAnswer(bob.page, "ITILFollowup");
});

test("list change banner when another technician updates a row", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");

  await goto(alice.page, "/front/computer.php");
  await waitForFrame(alice, (f) => f.t === "watching", "watching");

  await goto(bob.page, `/front/computer.form.php?id=${items.computer}`);
  const form = bob.page
    .locator("form")
    .filter({ has: bob.page.locator(`input[name='id'][value='${items.computer}']`) })
    .filter({ has: bob.page.locator("[name='update']") });
  await form.locator("input[name='comment'], textarea[name='comment']").first().fill("Primary application node — Rack B3 (firmware upgraded)");
  await Promise.all([bob.page.waitForEvent("load"), form.locator("[name='update']").first().click()]);

  await expect(alice.page.locator(".glpi-rt-list-changed")).toBeVisible();
  await shoot(alice.page, "list-changed", [alice.page.locator(".glpi-rt-list-changed"), alice.page.locator("table.search-results")], 16);
});

test("asset presence and exclusive form lock", async ({ browser }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  const id = items.computer;

  for (const s of [alice, bob]) await goto(s.page, `/front/computer.form.php?id=${id}`);
  await waitForFrame(alice, (f) => f.t === "presence" && f.room === `Computer:${id}` && f.users.length >= 2, "both on computer");

  const form = bob.page
    .locator("form")
    .filter({ has: bob.page.locator(`input[name='id'][value='${id}']`) })
    .filter({ has: bob.page.locator("[name='update']") });
  await form.locator("input[name='name']").focus();
  await expect(alice.page.locator(".glpi-rt-editor")).toContainText(/bob/i);
  await expect(alice.page.locator(`.glpi-rt-presence[data-room="Computer:${id}"] .glpi-rt-avatar.is-editing`)).toBeVisible();

  await alice.page.mouse.move(0, 819);
  await alice.page.screenshot({ path: out("asset"), clip: { x: 0, y: 0, width: 1360, height: 520 } });
});

test("configuration page with all green checks, feature toggles, allowed groups, and Copy diagnostics", async ({ browser }) => {
  const bob = await login(browser, "bob");

  // Enable and run inboxpurge (frozen by up.sh) so every health check is green.
  await goto(
    bob.page,
    "/front/crontask.php?criteria[0][field]=1&criteria[0][searchtype]=contains&criteria[0][value]=inboxpurge",
  );
  const cronLink = bob.page.locator("table.search-results a[href*='crontask.form.php?id=']").first();
  if ((await cronLink.count()) > 0) {
    const href = await cronLink.getAttribute("href");
    if (href) {
      await goto(bob.page, href);
      const stateSelect = bob.page.locator("select[name='state']");
      await expect(stateSelect).toBeAttached();
      await stateSelect.evaluate((el: HTMLSelectElement) => {
        el.value = "1"; // CronTask::STATE_WAITING (Scheduled)
      });
      await Promise.all([
        bob.page.waitForEvent("load"),
        bob.page.locator("form button[name='update'], form input[name='update']").first().click(),
      ]);
    }
  }
  if (glpiConsole) {
    await glpiConsole("plugins:rtseed:cron", "inboxpurge");
    await glpiConsole("plugins:rtseed:cron", "slaalert");
  }

  await bob.page.setViewportSize({ width: 1360, height: 1400 });
  await goto(bob.page, "/plugins/realtime/front/config.php");
  await expect(bob.page.locator("#glpi-rt-browser-checks tr")).toHaveCount(2, { timeout: 15_000 });
  await expect(bob.page.locator("#glpi-rt-browser-checks tr").nth(1)).toContainText(/bob/i);
  await expect(bob.page.locator("#glpi-rt-health .glpi-rt-badge-warning, #glpi-rt-health .glpi-rt-badge-error")).toHaveCount(0);
  await expect(bob.page.locator("#glpi-rt-copy-diag")).toBeVisible();
  await expect(bob.page.locator("#glpi-rt-feature_presence")).toBeVisible();
  await expect(bob.page.locator("#glpi-rt-group-list")).toBeVisible();

  await bob.page.evaluate(() => window.scrollTo(0, 0));
  const box = (await bob.page.locator("#glpi-rt-health").boundingBox())!;
  await bob.page.screenshot({
    path: out("checks"),
    clip: { x: box.x, y: Math.max(0, box.y - 8), width: box.width, height: box.height + 16 },
    fullPage: true,
  });
});
