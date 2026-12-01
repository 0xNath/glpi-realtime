import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The directory of the lock that lets some tests run alone (tests/helpers.ts, `exclusive`),
 * new for each run, for every worker (E2E_LOCK_DIR); removed at the end of the run.
 */
export default function globalSetup() {
  const dir = mkdtempSync(join(tmpdir(), "glpi-realtime-e2e-"));
  mkdirSync(join(dir, "running"));
  process.env.E2E_LOCK_DIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
