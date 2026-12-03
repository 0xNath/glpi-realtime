#!/usr/bin/env bash
# Test coverage, to see what no test exercises (no threshold: the browser code is mostly
# covered by the end-to-end tests, which this does not measure). Rust with cargo-llvm-cov,
# the PHP plugin with pcov or Xdebug (each skipped when absent), the client with Node's
# built-in coverage. Needs what scripts/test-all.sh needs.
#   PHP_COVERAGE_OUT=<dir>   keeps the plugin's coverage files there (default: removed)
#   PHP_E2E_COVERAGE=<dir>   adds an e2e run's (e2e/env/php-coverage.sh) to the plugin's
#                            numbers: what no test at all, unit nor e2e, runs
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "== Rust (unit + integration)"
if cargo llvm-cov --version >/dev/null 2>&1; then
    (cd "$ROOT/server" && cargo llvm-cov -q --summary-only --show-missing-lines)
else
    echo "skip: cargo-llvm-cov is not installed (cargo install cargo-llvm-cov; rustup component add llvm-tools-preview)"
fi

echo "== PHP plugin"
PHP=${PHP:-$(command -v php-legacy || command -v php)}
if "$PHP" -m 2>/dev/null | grep -qxiE 'pcov|xdebug'; then
    dir=${PHP_COVERAGE_OUT:-$(mktemp -d)}
    mkdir -p "$dir"
    PHP_COVERAGE_DIR="$dir" "$ROOT/scripts/test-php.sh" >/dev/null
    if [[ -n "${PHP_E2E_COVERAGE:-}" ]]; then
        echo "(unit tests and the e2e run of $PHP_E2E_COVERAGE)"
        "$PHP" "$ROOT/plugin/tests/coverage_report.php" "$dir" "$PHP_E2E_COVERAGE"
    else
        "$PHP" "$ROOT/plugin/tests/coverage_report.php" "$dir"
    fi
    [[ -n "${PHP_COVERAGE_OUT:-}" ]] || rm -rf "$dir"
else
    echo "skip: neither pcov nor Xdebug in $PHP (pecl install pcov)"
fi

echo "== Client (unit tests; DOM code is covered by e2e/)"
(cd "$ROOT/client" && npm run -s coverage) | sed -n '/start of coverage report/,/end of coverage report/p'
