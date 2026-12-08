import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";

import { defineConfig } from "@playwright/test";
import { config as loadEnv } from "dotenv";

// Your GLPI (../.e2e.env), or the disposable one of e2e/env/up.sh (E2E_ENV_FILE).
loadEnv({ path: process.env.E2E_ENV_FILE ?? new URL("../.e2e.env", import.meta.url).pathname, quiet: true });

// The system's Chromium when there is one, else Playwright's (npx playwright install chromium).
const chromium = process.env.CHROMIUM ?? (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined);

// The disposable environment creates each test's own items (E2E_SEED, see tests/helpers.ts):
// tests run in parallel. Your GLPI's tests share its items: one at a time.
const ownItems = !!process.env.E2E_SEED;

export default defineConfig({
  testDir: "./tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  // Each test drives two or three Chromium sessions against one GLPI container: more
  // workers than half the CPUs only slow every test down (4 CPUs: 2 workers).
  workers: ownItems ? Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2))) : 1,
  fullyParallel: ownItems,
  // The lock of the tests that run alone (tests/helpers.ts, `exclusive`).
  globalSetup: "./global-setup.ts",
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: process.env.GLPI_URL,
    headless: true,
    // The disposable environment's certificate is self-signed; SharedWorker runs in a
    // separate worker network context in Chromium that needs the CLI flag too.
    ignoreHTTPSErrors: process.env.E2E_INSECURE === "1",
    launchOptions: {
      ...(chromium ? { executablePath: chromium } : {}),
      ...(process.env.E2E_INSECURE === "1" ? { args: ["--ignore-certificate-errors"] } : {}),
    },
    trace: "retain-on-failure",
  },
});
