
import { closeAnswer, expect, listUrl, login, openAnswer, openItem, openTicketAsAllowed, ownItems, presenceSettled, test, typeAnswer, waitForFrame } from "./helpers.ts";

test("while one technician edits the fields, the other's are read-only", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  // Alice starts editing a field of the fields panel.
  await alice.page.locator("#itil-form select, #itil-form input:not([type=hidden])").first().focus();
  await waitForFrame(bob, (f) => f.t === "lock" && f.scope === "fields" && /alice/i.test(f.holder?.name ?? ""), "fields lock");
  await expect(bob.page.locator(".glpi-rt-editor")).toContainText(/alice/i);
  await expect(bob.page.locator("button[name='update'][form='itil-form']")).toBeDisabled();

  // Alice closes her tab: the lock goes, Bob may edit.
  await alice.context.close();
  await expect(bob.page.locator("button[name='update'][form='itil-form']")).toBeEnabled();
  await bob.context.close();
});

test("who is writing shows in the timeline, and the draft can be followed live", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  await openAnswer(alice.page, "ITILFollowup");
  const placeholder = bob.page.locator(".itil-timeline > .glpi-rt-composing:not(.glpi-rt-draft-left)");
  await expect(placeholder).toContainText(/alice/i);

  const draft = `brouillon e2e ${Date.now()}`;
  await typeAnswer(alice.page, "ITILFollowup", draft);
  await placeholder.getByRole("button", { name: /rejoindre|join/i }).click();
  const frame = placeholder.locator("iframe[sandbox]");
  await expect(frame).toHaveAttribute("srcdoc", new RegExp(draft));
  await expect(frame).toHaveAttribute("sandbox", ""); // no script in the draft can run

  await closeAnswer(alice.page, "ITILFollowup");
  await expect(placeholder).toHaveCount(0);
  await alice.context.close();
  await bob.context.close();
});

test("a solution cannot be written while someone edits the fields", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  await alice.page.locator("#itil-form select, #itil-form input:not([type=hidden])").first().focus();
  await waitForFrame(bob, (f) => f.t === "lock" && f.scope === "fields" && !!f.holder, "fields lock");
  const solution = bob.page.locator("[data-bs-target='#new-ITILSolution-block']:not(#new-ITILSolution-block *)").first();
  if ((await solution.count()) === 0) test.skip(true, "rt-bob cannot solve the test ticket");
  await expect(solution).toHaveAttribute("aria-disabled", "true");
  await alice.context.close();
  await bob.context.close();
});

test("the ticket list shows who is on each ticket", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  // Real people may be on your GLPI's test ticket too (an rt-alice tab left open...): compare.
  const before = (await presenceSettled(bob, ticket.room)).users.length;
  await alice.page.goto(listUrl(ticket));
  await waitForFrame(alice, (f) => f.t === "watching", "watching");
  const watching = alice.frames.find((f) => f.t === "watching")!;
  test.skip(!watching.rooms.includes(ticket.room), `ticket ${ticket.id} is not on the first page of rt-alice's list`);
  await expect(alice.page.locator(".glpi-rt-row-presence .glpi-rt-mini[title*='bob' i]")).toBeVisible();
  // Looking at the list does not put Alice on the ticket (the list Bob gets once every
  // change made so far reached him).
  const last = await presenceSettled(bob, ticket.room);
  expect(last.users.length, "nobody added by looking at the list").toBe(before);
  await alice.context.close();
  await bob.context.close();
});

test("a draft left by a closed tab can be taken over, with its text", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  await openAnswer(alice.page, "ITILFollowup");
  const draft = `reprise e2e ${Date.now()}`;
  await typeAnswer(alice.page, "ITILFollowup", draft);
  await expect(bob.page.locator(".itil-timeline > .glpi-rt-composing:not(.glpi-rt-draft-left)")).toContainText(/alice/i);
  // The draft is shared as she types (debounced): its last version is sent before her tab goes.
  await expect
    .poll(() => alice.sent.some((f) => f.t === "draft" && f.room === ticket.room && f.kind === "followup" && String(f.html).includes(draft)), {
      message: "alice: the draft with its text sent",
    })
    .toBe(true);

  // Alice's tab goes: Bob may take the draft over, into his own followup form.
  await alice.context.close();
  const left = bob.page.locator(".itil-timeline > .glpi-rt-draft-left[data-kind='followup']");
  await left.getByRole("button", { name: /take over|prendre la suite/i }).click();
  await expect
    .poll(() => bob.page.evaluate(() => {
      const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']");
      try {
        return area ? ((window as any).tinymce?.get(area.id)?.getContent() ?? "") : "";
      } catch {
        return ""; // editor not initialized yet
      }
    }))
    .toContain(draft);
  await closeAnswer(bob.page, "ITILFollowup");
});

test("a draft's HTML is sanitized when taken over: a writer's script never runs in the taker's page", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "subscribed");

  // A writer may send any HTML through the WebSocket, not only what her editor produces.
  const marker = `reprise piégée ${Date.now()}`;
  const html =
    `<p>${marker}</p><img src="x" onerror="window.top.__rtPwned = 'img'">` +
    `<script>window.top.__rtPwned = 'script'</script><a href="javascript:window.top.__rtPwned='link'">lien</a>`;
  await waitForFrame(alice, (f) => f.t === "subscribed" && f.room === ticket.room, "alice subscribed");
  await alice.page.evaluate(([room, html]) => {
    (window as any).glpiRealtime.send({ t: "draft", room, kind: "followup", html, private: false });
  }, [ticket.room, html] as const);
  await waitForFrame(bob, (f) => f.t === "draft_info" && f.room === ticket.room && f.kind === "followup" && f.writer != null, "bob: alice's draft");
  expect(alice.frames.filter((f) => f.t === "error"), "the server took the draft").toEqual([]);

  await alice.context.close();
  const left = bob.page.locator(".itil-timeline > .glpi-rt-draft-left[data-kind='followup']");
  await left.getByRole("button", { name: /take over|prendre la suite/i }).click();
  const content = () =>
    bob.page.evaluate(() => {
      const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']");
      try {
        return area ? ((window as any).tinymce?.get(area.id)?.getContent() ?? "") : "";
      } catch {
        return ""; // editor not initialized yet
      }
    });
  await expect.poll(content).toContain(marker);
  // GLPI's editor (TinyMCE, DOMPurify) dropped what could run; nothing ran meanwhile.
  const taken = await content();
  expect(taken).not.toMatch(/onerror|<script|javascript:/i);
  // The same broken image, loaded by the test: once it failed, the editor's had too.
  await bob.page.evaluate(() => new Promise((done) => {
    const probe = new Image();
    probe.onerror = probe.onload = () => done(null);
    probe.src = "x";
  }));
  expect(await bob.page.evaluate(() => (window as any).__rtPwned ?? null)).toBeNull();
  await closeAnswer(bob.page, "ITILFollowup");
});

test("GLPI refuses a second solution, whatever the browser does", async ({ browser, item }) => {
  const ticket = await item("solutionTicket");
  test.skip(!ticket.id, "RT_SOLUTION_TICKET_ID is not set (a ticket rt-alice and rt-bob may solve, which the test solves)");
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  expect(await openItem(alice, "Ticket", ticket.id)).toBe(200);
  await expect(alice.page.locator(".itil-timeline")).toBeVisible();
  // Your GLPI's ticket is solved for good: once the test ran, there is nothing left to test.
  test.skip(!ownItems && await alice.page.locator(".itil-timeline").getByText("solution e2e").count() > 0, "already solved by an earlier run");
  expect(await openItem(bob, "Ticket", ticket.id)).toBe(200);
  // Bob's page is loaded before Alice's solution exists. (Had he opened his solution form
  // first, Alice's would be locked: one solution is written at a time.)
  await openAnswer(alice.page, "ITILSolution");
  await typeAnswer(alice.page, "ITILSolution", `solution e2e ${Date.now()}`);
  // GLPI 12 saves it without reloading the page; GLPI 11 reloads it.
  await alice.page.locator("#new-ITILSolution-block button[type=submit][name=add]").click();
  await expect(alice.page.locator(".itil-timeline")).toContainText("solution e2e", { timeout: 20_000 });

  // Bob's page now says the solution is taken, and blocks his: he sends it anyway, as a
  // browser without the real-time client would, from his old page.
  await openAnswer(bob.page, "ITILSolution");
  await typeAnswer(bob.page, "ITILSolution", "second solution e2e");
  const answer = await bob.page.evaluate(async () => {
    const form = document.querySelector<HTMLFormElement>("#new-ITILSolution-block form")!;
    (window as any).tinymce?.triggerSave?.();
    const body = new FormData(form);
    body.set("add", "1");
    const resp = await fetch(form.action, { method: "POST", body, credentials: "same-origin" });
    return resp.text(); // after GLPI's redirect: the page with its message
  });
  expect(answer).toMatch(/already been proposed|déjà été proposée/i);
  await bob.page.reload();
  await expect(bob.page.locator(".itil-timeline")).not.toContainText("second solution e2e");
});

test("checking a task checkbox does not block saving a ticket field edit", async ({ browser, ticket }) => {
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(bob, ticket);

  // Add a TODO task first, then reload so form#itil-form starts cleanly with the task present.
  const marker = `task-guard-e2e-${Date.now()}`;
  await openAnswer(bob.page, "TicketTask");
  await typeAnswer(bob.page, "TicketTask", marker);
  await bob.page.locator("#new-TicketTask-block button[type=submit][name=add]").click();
  await expect(bob.page.locator(".itil-timeline")).toContainText(marker, { timeout: 20_000 });
  await bob.page.reload();
  await expect(bob.page.locator(".itil-timeline")).toContainText(marker, { timeout: 20_000 });

  // Wait until the wall-clock second advances so date_mod (1-second precision in MariaDB)
  // is guaranteed to change when toggling the task checkbox.
  const loadedSec = Math.floor(Date.now() / 1000);
  await expect.poll(() => Math.floor(Date.now() / 1000)).toBeGreaterThan(loadedSec);
  const taskItem = bob.page.locator(".timeline-item").filter({ hasText: marker }).first();
  const toggle = taskItem.locator("input.task-state-checkbox, [onclick*='change_task_state']").first();
  await expect(toggle).toBeVisible();
  const stateResp = bob.page.waitForResponse((r) => r.url().includes("ajax/timeline.php") && r.request().method() === "POST");
  await toggle.click();
  expect((await stateResp).status()).toBe(200);

  // Edit a ticket field and save: ConcurrencyGuard must accept the update (no false conflict).
  const extId = `guard-ok-${Date.now()}`;
  const extInput = bob.page.locator("#itil-form input[name='externalid']");
  await expect(extInput).toBeVisible();
  await extInput.fill(extId);
  await Promise.all([
    bob.page.waitForEvent("load"),
    bob.page.locator("button[name='update'][form='itil-form']").first().click(),
  ]);
  await expect(bob.page.locator("body")).not.toContainText(/changed this item while you were editing it|a modifié cet élément pendant que vous l'éditiez/i);
  await expect(bob.page.locator("#itil-form input[name='externalid']")).toHaveValue(extId);
  await bob.context.close();
});

test("a live draft updates via incremental draft_patch and hands off cleanly to a requester", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(alice, (f) => f.t === "subscribed" && f.room === ticket.room, "alice subscribed");
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "bob subscribed");

  // Start a draft long enough (>64 unchanged bytes) that a small edit uses incremental draft_patch.
  await openAnswer(alice.page, "ITILFollowup");
  const baseText = `Incremental draft patch test body with enough unchanged prefix bytes for UTF-8 diffing - ${Date.now()}`;
  await typeAnswer(alice.page, "ITILFollowup", baseText);

  const placeholder = bob.page.locator(".itil-timeline > .glpi-rt-composing:not(.glpi-rt-draft-left)");
  await expect(placeholder).toContainText(/alice/i);
  await placeholder.getByRole("button", { name: /rejoindre|join/i }).click();
  const frame = placeholder.locator("iframe[sandbox]");
  await expect.poll(() => frame.getAttribute("srcdoc")).toContain(baseText);
  await waitForFrame(
    alice,
    (f) => f.t === "draft_info" && f.room === ticket.room && f.kind === "followup" && typeof f.rev === "number" && f.rev >= 1,
    "alice draft_info rev",
  );

  // Append a short suffix so SharedDrafts emits an incremental `draft_patch` frame.
  const suffix = " +patched";
  const updatedText = `${baseText}${suffix}`;
  await typeAnswer(alice.page, "ITILFollowup", updatedText);
  await expect
    .poll(() => alice.sent.some((f) => f.t === "draft_patch" && f.room === ticket.room && f.kind === "followup" && String(f.insert).includes("+patched")), {
      message: "alice sent incremental draft_patch",
    })
    .toBe(true);
  await expect(frame).toHaveAttribute("srcdoc", /\+patched/);

  // Bob requests ownership; Alice accepts the handoff; Bob's editor receives the patched draft text.
  // GLPI 12 loads answer blocks asynchronously: ensure Bob's followup block is attached before handoff.
  await expect(bob.page.locator("#new-ITILFollowup-block")).toBeAttached({ timeout: 15_000 });
  await placeholder.getByRole("button", { name: /request hand|demander la main/i }).click();
  const requestBanner = alice.page.locator("#new-ITILFollowup-block .glpi-rt-draft-request");
  await expect(requestBanner).toBeVisible();
  await requestBanner.getByRole("button", { name: /^(accept|céder)$/i }).click();

  await expect
    .poll(() =>
      bob.page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']");
        try {
          return area ? ((window as any).tinymce?.get(area.id)?.getContent() ?? "") : "";
        } catch {
          return "";
        }
      }),
      { message: "bob received handed-off draft text" },
    )
    .toContain(updatedText);

  await closeAnswer(bob.page, "ITILFollowup");
  await alice.context.close();
  await bob.context.close();
});

test("pasted draft images upload via draft_image_put, hydrate in follower preview, and clean up on draft_end", async ({ browser, ticket }) => {
  const alice = await login(browser, "alice");
  const bob = await login(browser, "bob");
  await openTicketAsAllowed(alice, ticket);
  await openTicketAsAllowed(bob, ticket);
  await waitForFrame(alice, (f) => f.t === "subscribed" && f.room === ticket.room, "alice subscribed");
  await waitForFrame(bob, (f) => f.t === "subscribed" && f.room === ticket.room, "bob subscribed");

  const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const marker = `pasted-img-e2e-${Date.now()}`;
  await openAnswer(alice.page, "ITILFollowup");
  await expect
    .poll(() =>
      alice.page.evaluate(() => {
        const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']");
        return !!(area && (window as any).tinymce?.get(area.id)?.initialized);
      }),
    )
    .toBe(true);
  await alice.page.evaluate(
    ({ marker, png1x1 }) => {
      const area = document.querySelector<HTMLTextAreaElement>("#new-ITILFollowup-block textarea[name='content']")!;
      const ed = (window as any).tinymce.get(area.id);
      ed.setContent(`<p>${marker}</p><p><img src="data:image/png;base64,${png1x1}" alt="dot"></p>`);
      ed.dispatch("input");
    },
    { marker, png1x1 },
  );

  const putOk = await waitForFrame(
    alice,
    (f) => f.t === "draft_image_ok" && f.room === ticket.room && f.kind === "followup",
    "alice draft_image_ok",
  );
  expect(alice.sent.some((f) => f.t === "draft_image_put" && f.image_id === putOk.image_id && f.mime === "image/png")).toBe(true);

  const placeholder = bob.page.locator(".itil-timeline > .glpi-rt-composing:not(.glpi-rt-draft-left)");
  await expect(placeholder).toContainText(/alice/i);
  await placeholder.getByRole("button", { name: /rejoindre|join/i }).click();
  const imgFrame = await waitForFrame(
    bob,
    (f) => f.t === "draft_image" && f.room === ticket.room && f.image_id === putOk.image_id && f.mime === "image/png",
    "bob draft_image",
  );
  expect(imgFrame.data).toBe(png1x1);
  const frame = placeholder.locator("iframe[sandbox]");
  await expect(frame).toHaveAttribute("srcdoc", new RegExp(marker));
  await expect(frame).toHaveAttribute("srcdoc", /data:image\/png;base64,/);

  // Closing Alice's form sends draft_end and purges the pasted image from Valkey.
  const bobBeforeEnd = bob.frames.length;
  await closeAnswer(alice.page, "ITILFollowup");
  await expect(placeholder).toHaveCount(0);
  await expect
    .poll(() =>
      bob.frames
        .slice(bobBeforeEnd)
        .some((f) => f.t === "draft_info" && f.room === ticket.room && f.draft_id === putOk.draft_id && f.writer === null && !f.away),
      { message: "bob received draft_end draft_info" },
    )
    .toBe(true);

  const reqId = await bob.page.evaluate(
    ({ room, draftId, imageId }) =>
      (window as any).glpiRealtime.send({ t: "draft_image_get", room, kind: "followup", draft_id: draftId, image_id: imageId }),
    { room: ticket.room, draftId: putOk.draft_id, imageId: putOk.image_id },
  );
  const gone = await waitForFrame(bob, (f) => f.t === "draft_image" && f.id === reqId, "bob purged draft_image");
  expect(gone.data).toBeNull();
  expect(gone.mime).toBeNull();

  await alice.context.close();
  await bob.context.close();
});
