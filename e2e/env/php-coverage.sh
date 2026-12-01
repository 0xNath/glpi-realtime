#!/usr/bin/env bash
# After an e2e run in an environment started with PHP_COVERAGE=on (up.sh): copies the
# plugin's PHP coverage (one JSON file per distinct result, plugin/tests/coverage_prepend.php)
# into the directory $1 and prints it per file, added up with the directories that follow
# (e.g. the unit tests', PHP_COVERAGE_OUT of scripts/coverage.sh):
#   e2e/env/php-coverage.sh /tmp/e2e-cov [/tmp/unit-cov]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
OUT=${1:?usage: php-coverage.sh <output directory> [other coverage directories]}
shift
if [[ -z "${COMPOSE:-}" ]]; then
    if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"; else COMPOSE=podman-compose; fi
fi
# shellcheck disable=SC2086
compose() { $COMPOSE -f "$HERE/compose.yaml" "$@"; }
compose exec -T glpi test -d /tmp/rt-coverage \
    || { echo "!! no coverage in the running environment: start it with PHP_COVERAGE=on e2e/env/up.sh" >&2; exit 1; }
mkdir -p "$OUT"
compose exec -T glpi tar -c -C /tmp/rt-coverage --exclude='*.tmp' . | tar -x -C "$OUT"
echo "$(find "$OUT" -name '*.json' | wc -l) coverage files in $OUT"
PHP=${PHP:-$(command -v php-legacy || command -v php)}
"$PHP" "$ROOT/plugin/tests/coverage_report.php" "$OUT" "$@"
