#!/usr/bin/env bash
# Runs every test suite. Needs valkey-server, php-legacy (or php) with the redis extension,
# composer (PHPStan), node.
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
(cd "$ROOT/server" && cargo clippy --all-targets --locked -q -- -D warnings && cargo test --locked -q)

echo "== Rust dependencies: licenses, sources, duplicates (server/deny.toml)"
# Offline and under a second. Advisories need the RustSec database: the CI's audit job
# checks them (cargo deny check).
if command -v cargo-deny >/dev/null; then
    (cd "$ROOT/server" && cargo deny --log-level error --offline --locked check bans licenses sources)
else
    echo "-- cargo-deny not installed: skipped (the CI's audit job runs it)"
fi

echo "== PHP plugin"
"$ROOT/scripts/test-php.sh"

echo "== PHP plugin: static analysis (PHPStan, against GLPI 11 and 12)"
"$ROOT/scripts/phpstan.sh"

echo "== Deployment scripts"
"$ROOT/scripts/test-deploy.sh"

echo "== Client"
(cd "$ROOT/client" && npm run -s typecheck && npm run -s lint && npm test --silent)

echo "== Cross-language contract (Rust <-> TS <-> PHP)"
"$ROOT/scripts/test-contract.sh"

echo "All suites passed."
