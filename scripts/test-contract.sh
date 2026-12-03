#!/usr/bin/env bash
# Cross-language contract checks (Rust <-> TypeScript <-> PHP):
# shared constants, enum/tag parity, and wire-format roundtrip.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

(cd "$ROOT/server" && cargo test -q --test contract)
(
    cd "$ROOT/client"
    if [[ -x node_modules/.bin/tsc ]]; then
        npm run -s typecheck
    fi
    node --experimental-strip-types --no-warnings --test test/contract.test.ts
)
