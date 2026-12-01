import config from "./playwright.config.ts";

// The README's and GLPI catalog's screenshots, from the disposable environment:
//   env/up.sh && E2E_ENV_FILE=../.e2e.local.env npx playwright test --config screenshots.config.ts
export default {
  ...config,
  testDir: "./screenshots",
  // On the shared items of e2e/env/up.sh: one at a time.
  workers: 1,
  fullyParallel: false,
  use: { ...config.use, viewport: { width: 1360, height: 820 }, deviceScaleFactor: 1, trace: "off" },
};
