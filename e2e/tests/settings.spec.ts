import { expect, glpiConsole, login, test } from "./helpers.ts";

// The plugin's settings, for every page: no other test runs meanwhile.
test.use({ exclusive: true });

test("the plugin's settings are changed from GLPI, checked before saving", async ({ browser }) => {
  const bob = await login(browser, "bob");
  await bob.page.goto("/plugins/realtime/front/config.php");
  const form = bob.page.locator("#glpi-rt-settings");
  await expect(form).toBeVisible();
  const software = form.locator("input[name='itemtypes[]'][value='Software']");
  const wasChecked = await software.isChecked();

  try {
    // An item type more: saved, and the page (with its checks) shows it.
    await software.setChecked(!wasChecked);
    await Promise.all([bob.page.waitForEvent("load"), form.getByRole("button", { name: /^(save|enregistrer)$/i }).click()]);
    await expect(bob.page.locator("body")).toContainText(/settings saved|réglages enregistrés/i);
    await expect(bob.page.locator("#glpi-rt-settings input[name='itemtypes[]'][value='Software']")).toBeChecked({ checked: !wasChecked });

    // A wrong value: refused, nothing saved.
    await bob.page.locator("#glpi-rt-settings input[name='ws_path']").fill("ws");
    await Promise.all([bob.page.waitForEvent("load"), bob.page.locator("#glpi-rt-settings").getByRole("button", { name: /^(save|enregistrer)$/i }).click()]);
    await expect(bob.page.locator("body")).toContainText(/starts with \/|commence par \//i);
    await expect(bob.page.locator("#glpi-rt-settings input[name='ws_path']")).toHaveValue("/ws");
  } finally {
    // Back as it was; the WebSocket still works with the saved settings.
    await bob.page.goto("/plugins/realtime/front/config.php");
    const resetForm = bob.page.locator("#glpi-rt-settings");
    await expect(resetForm).toBeVisible();
    await resetForm.locator("input[name='itemtypes[]'][value='Software']").setChecked(wasChecked);
    await Promise.all([bob.page.waitForEvent("load"), resetForm.getByRole("button", { name: /^(save|enregistrer)$/i }).click()]);
  }
  await expect(bob.page.locator("#glpi-rt-browser-checks tr").nth(1)).toContainText(/connected|connecté/i, { timeout: 15_000 });
});

test("the WebSocket goes to the plugin setting ws_path, where the session cookie is sent", async ({ browser }) => {
  test.skip(!glpiConsole, "changes a setting through GLPI's console (disposable environment only)");
  const set = (v: string) => glpiConsole!("config:set", "--context=plugin:realtime", "ws_path", v);
  await set("/rt-elsewhere");
  try {
    // A new session: its token's cookie is issued with the setting as its Path.
    const alice = await login(browser, "alice", { fresh: true });
    await alice.page.goto("/front/central.php");
    await expect(alice.page.locator('meta[name="glpi-realtime-ws-path"]')).toHaveAttribute("content", "/rt-elsewhere");
    await expect.poll(() => alice.wsUrls.some((u) => new URL(u).pathname === "/rt-elsewhere")).toBe(true);
    const cookie = (await alice.context.cookies()).find((c) => c.name === "glpi_rt");
    expect(cookie?.path).toBe("/rt-elsewhere");
  } finally {
    await set("/ws");
  }
});
