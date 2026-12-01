#!/usr/bin/env bash
# Runs every test suite. Needs valkey-server, php-legacy (or php) with the redis extension, node.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "== End-to-end tests: no fixed pauses"
# A fixed pause is too short on a slow runner and hides flaky tests: wait on a condition
# (web-first assertions, expect.poll, expect.toPass; helpers.ts presenceSettled, retrying).
if grep -rn "waitForTimeout" "$ROOT/e2e/tests"; then
    echo "!! waitForTimeout in e2e/tests (above): wait on a condition instead" >&2
    exit 1
fi

echo "== Rust (unit + integration + interop)"
(cd "$ROOT/server" && cargo clippy --all-targets -q -- -D warnings && cargo test -q)

echo "== PHP plugin"
"$ROOT/scripts/test-php.sh"

echo "== Deployment scripts"
"$ROOT/scripts/test-deploy.sh"

echo "== Client"
(cd "$ROOT/client" && npm run -s typecheck && npm test --silent)

echo "All suites passed."
