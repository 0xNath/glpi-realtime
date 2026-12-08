#!/usr/bin/env bash
# After an e2e run: fails if GLPI's PHP error log mentions the plugin. A PHP error of the
# plugin (a fatal one in a tab, a warning in a hook, a call GLPI deprecated: the disposable
# GLPI logs deprecations, e2e/env/local_define.php) may break nothing a test looks at.
# Copies the log to $1 when given (the CI uploads it with the test results).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
if [[ -z "${COMPOSE:-}" ]]; then
    if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"; else COMPOSE=podman-compose; fi
fi
LOG=/var/glpi/logs/php-errors.log
# shellcheck disable=SC2086
content="$($COMPOSE -f "$HERE/compose.yaml" exec -T glpi sh -c 'if [ -f "$1" ]; then cat "$1"; fi' _ "$LOG")"
if [[ -n "${1:-}" ]]; then
    mkdir -p "$(dirname "$1")"
    printf '%s\n' "$content" > "$1"
fi
# Expected: GLPI's notice when an upgrade's new files show up (UPGRADE_FROM), before
# deploy/install.sh runs the plugin's update.
expected='Plugin "realtime" version changed. It has been deactivated as its update process has to be launched.'
if grep -i realtime <<<"$content" | grep -vF "$expected"; then
    echo "!! GLPI's $LOG mentions the plugin (above)" >&2
    exit 1
fi
echo "GLPI's $LOG: nothing about the plugin ($(grep -c . <<<"$content" || true) lines in all)"
