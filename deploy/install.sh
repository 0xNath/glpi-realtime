#!/usr/bin/env bash
# Installs or upgrades glpi-realtime's own files: the server binary and the GLPI plugin.
# Run it the first time and after every update; it is idempotent.
#
# It never creates nor edits configuration: /etc/glpi-realtime/config.toml, the systemd
# unit, the system user, the web server (vhost), PHP and Valkey are yours to set up once,
# from deploy/examples/ (see docs/install.md).
#
# From the repository, build first, as your user:
#   (cd server && cargo build --release) && (cd client && npm ci && npm run build)
# or use a release archive (scripts/release.sh), which holds the built files. Then, as root:
#   sudo deploy/install.sh
#
# Settings (environment variables), with their defaults:
#   GLPI_DIR=/var/www/glpi            GLPI installation (contains bin/console)
#   PREFIX=/usr/local                 the binary goes to $PREFIX/bin/glpi-realtime
#   CONFIG=/etc/glpi-realtime/config.toml   only read, to check it before switching binaries
#   PHP=php                           PHP CLI command, e.g. PHP=php8.4, PHP=php-legacy, or
#                                     PHP="env PHP_INI_SCAN_DIR=:/etc/webapps/glpi/php-cli php-legacy"
#   GLPI_USER=<owner of $GLPI_DIR/files>   system user running GLPI's console
#   GLPI_ADMIN=glpi                   GLPI super-admin account for plugin:install
#   SERVICE=glpi-realtime             systemd unit restarted if it exists ("" to skip)
#   SKIP_PLUGIN_UPGRADE=0             1: copy the plugin files only (run GLPI's
#                                     plugin install/upgrade yourself)
#   RELOAD_PHP=                       command reloading GLPI's PHP once the files are copied, so
#                                     that opcache serves no old file next to new ones, e.g.
#                                     "systemctl reload php8.4-fpm",
#                                     "systemctl reload apache2" (empty: the script waits until
#                                     PHP revalidates, see OPCACHE_WAIT)
#   OPCACHE_WAIT=65                   seconds waited without RELOAD_PHP (opcache.revalidate_freq + 5;
#                                     0 when opcache.validate_timestamps revalidates every request)
#   SERVER=auto                       the server binary: auto installs it unless a distribution
#                                     package (.deb, .rpm) provides /usr/bin/glpi-realtime (the
#                                     package upgrades it); 1: always; 0: never (plugin only)
#   CHECK=1                           0: do not run the plugin's checks at the end
#                                     (bin/console plugins:realtime:check, never fails the install)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GLPI_DIR="${GLPI_DIR:-/var/www/glpi}"
PREFIX="${PREFIX:-/usr/local}"
CONFIG="${CONFIG:-/etc/glpi-realtime/config.toml}"
PHP="${PHP:-php}"
GLPI_ADMIN="${GLPI_ADMIN:-glpi}"
SERVICE="${SERVICE-glpi-realtime}"
SKIP_PLUGIN_UPGRADE="${SKIP_PLUGIN_UPGRADE:-0}"
# From a release archive (bin/glpi-realtime, no sources) or from the repository (built).
if [[ -x "$ROOT/bin/glpi-realtime" && ! -d "$ROOT/server" ]]; then
    BIN="$ROOT/bin/glpi-realtime"
else
    BIN="${BIN:-$ROOT/server/target/release/glpi-realtime}"
fi
DEST="$PREFIX/bin/glpi-realtime"
SERVER="${SERVER:-auto}"

die() { echo "!! $*" >&2; exit 1; }

# A distribution package provides the server: it installs and upgrades the binary itself.
packaged() {
    [[ -x /usr/bin/glpi-realtime ]] || return 1
    { command -v dpkg >/dev/null && dpkg -S /usr/bin/glpi-realtime >/dev/null 2>&1; } ||
        { command -v rpm >/dev/null && rpm -qf /usr/bin/glpi-realtime >/dev/null 2>&1; }
}
case "$SERVER" in
    auto) if packaged; then SERVER=0; PACKAGED=1; else SERVER=1; fi ;;
    0 | 1) ;;
    *) die "SERVER must be auto, 0 or 1" ;;
esac

# What is installed now (empty: first install), and what this installs.
version_of() { sed -n "s/.*define('PLUGIN_REALTIME_VERSION', '\([^']*\)').*/\1/p" "$1" 2>/dev/null || true; }
OLD_VERSION=$(version_of "$GLPI_DIR/plugins/realtime/setup.php")
NEW_VERSION=$(version_of "$ROOT/plugin/setup.php")
# Oldest version this one upgrades: older ones go through it first (docs/install.md, "Upgrading").
UPGRADE_FROM=0.9.1
if [[ -n "$OLD_VERSION" && "$(printf '%s\n' "$OLD_VERSION" "$UPGRADE_FROM" | sort -V | head -n1)" != "$UPGRADE_FROM" ]]; then
    die "glpi-realtime $OLD_VERSION is installed: upgrade to $UPGRADE_FROM first, then to $NEW_VERSION (docs/install.md, \"Upgrading\")"
fi

[[ $EUID -eq 0 ]] || die "run as root (sudo)"
[[ "$SERVER" == 0 || -x "$BIN" ]] || die "missing $BIN: run 'cargo build --release' in server/ first"
[[ -f "$ROOT/plugin/public/realtime.js" && -f "$ROOT/plugin/public/realtime-worker.js" && -f "$ROOT/plugin/public/realtime.css" && -f "$ROOT/plugin/public/realtime-world.js" && -f "$ROOT/plugin/public/realtime-world.css" ]] || die "missing client bundle: run 'npm run build' in client/ first"
[[ -f "$GLPI_DIR/bin/console" ]] || die "no GLPI in $GLPI_DIR (set GLPI_DIR)"
if [[ "$SKIP_PLUGIN_UPGRADE" != 1 ]]; then
    # Resolve the GLPI system user before modifying any binary or plugin files.
    GLPI_USER="${GLPI_USER:-$(stat -c %U "$GLPI_DIR/files" 2>/dev/null || true)}"
    [[ -n "$GLPI_USER" && "$GLPI_USER" != root ]] || die "cannot tell which user runs GLPI: set GLPI_USER (or SKIP_PLUGIN_UPGRADE=1)"
fi
# From the repository: refuse stale builds (sources newer than what would be installed).
if [[ "$SERVER" == 1 && -d "$ROOT/server/src" ]] && [[ -n "$(find "$ROOT/server/src" "$ROOT/server/Cargo.toml" "$ROOT/server/Cargo.lock" -newer "$BIN" -print -quit)" ]]; then
    die "$BIN is older than server/ sources: run 'cargo build --release' in server/ first"
fi
if [[ -d "$ROOT/client/src" ]] && {
    [[ -n "$(find "$ROOT/client/src" -newer "$ROOT/plugin/public/realtime.js" -print -quit)" ]] ||
    [[ -n "$(find "$ROOT/client/src" -newer "$ROOT/plugin/public/realtime-worker.js" -print -quit)" ]] ||
    [[ -n "$(find "$ROOT/client/src" -newer "$ROOT/plugin/public/realtime-world.js" -print -quit)" ]] ||
    [[ -n "$(find "$ROOT/client/src" -name '*.css' -newer "$ROOT/plugin/public/realtime.css" -print -quit)" ]] ||
    [[ -n "$(find "$ROOT/client/src" -name '*.css' -newer "$ROOT/plugin/public/realtime-world.css" -print -quit)" ]]
}; then
    die "plugin/public/realtime*.{js,css} is older than client/src: run 'npm run build' in client/ first"
fi

TODO=() # what is left for the user to do, said at the end

# --- Server binary ----------------------------------------------------------------------
if [[ "$SERVER" == 1 ]]; then
    echo "==> Server binary: $DEST"
    install -d "$PREFIX/bin"
    install -m 755 "$BIN" "$DEST.new"
    if [[ -f "$CONFIG" ]]; then
        # The new binary must accept the existing configuration before it replaces the old one.
        "$DEST.new" --config "$CONFIG" --check || { rm -f "$DEST.new"; die "$CONFIG is not valid for this version (see CHANGELOG.md)"; }
    else
        echo "   no $CONFIG yet"
        TODO+=("Server configuration: copy deploy/examples/config.toml.example to $CONFIG and adapt it (docs/install.md, step 3).")
    fi
    mv "$DEST.new" "$DEST"
elif [[ -n "${PACKAGED:-}" ]]; then
    echo "==> Server binary: provided by a distribution package (/usr/bin/glpi-realtime), not touched"
else
    echo "==> Server binary: not installed (SERVER=0)"
fi

# --- GLPI plugin --------------------------------------------------------------------------
echo "==> GLPI plugin: $GLPI_DIR/plugins/realtime"
NEW="$(mktemp -d "$GLPI_DIR/plugins/.realtime.new.XXXXXX")"
OLD=""
cleanup_staging() {
    if [[ -n "${NEW:-}" && -d "$NEW" ]]; then rm -rf "$NEW"; fi
}
trap cleanup_staging EXIT
cp -a --no-dereference "$ROOT/plugin/setup.php" "$ROOT/plugin/hook.php" "$ROOT/plugin/src" "$ROOT/plugin/ajax" \
    "$ROOT/plugin/front" "$ROOT/plugin/locales" "$ROOT/plugin/public" "$NEW/"
# Read-only for the web server, like GLPI's own code.
chown -R root:root "$NEW"
find "$NEW" -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +
if [[ -d "$GLPI_DIR/plugins/realtime" ]]; then
    OLD="$(mktemp -d "$GLPI_DIR/plugins/.realtime.old.XXXXXX")"
    mv -T "$GLPI_DIR/plugins/realtime" "$OLD"
fi
if ! mv -T "$NEW" "$GLPI_DIR/plugins/realtime"; then
    if [[ -n "$OLD" && -d "$OLD" ]]; then mv -T "$OLD" "$GLPI_DIR/plugins/realtime" || true; fi
    die "failed to install plugin into $GLPI_DIR/plugins/realtime"
fi
NEW=""
if [[ -n "$OLD" && -d "$OLD" ]]; then rm -rf "$OLD"; fi

# PHP's opcache may keep serving old plugin files for opcache.revalidate_freq seconds: the
# upgrade (and its activation) must only happen once PHP sees the new files only.
if [[ -n "${RELOAD_PHP:-}" ]]; then
    echo "==> Reloading PHP: $RELOAD_PHP"
    # shellcheck disable=SC2086
    $RELOAD_PHP
elif [[ "$SKIP_PLUGIN_UPGRADE" != 1 && "${OPCACHE_WAIT:-65}" -gt 0 ]]; then
    echo "==> Waiting ${OPCACHE_WAIT:-65} s for PHP's opcache to see the new files (set RELOAD_PHP to skip)"
    sleep "${OPCACHE_WAIT:-65}"
fi

if [[ "$SKIP_PLUGIN_UPGRADE" != 1 ]]; then
    echo "==> Plugin install/upgrade (as $GLPI_USER, with: $PHP)"
    # Creates or upgrades the plugin's tables and cron task (settings are kept), then
    # activates it: GLPI disables a plugin whose version changed until it is upgraded.
    # shellcheck disable=SC2086 # $PHP may hold "env VAR=... php"
    runuser -u "$GLPI_USER" -- $PHP "$GLPI_DIR/bin/console" plugin:install --force --username="$GLPI_ADMIN" realtime
    # shellcheck disable=SC2086
    runuser -u "$GLPI_USER" -- $PHP "$GLPI_DIR/bin/console" plugin:activate realtime
fi

# --- Service ------------------------------------------------------------------------------
if [[ -n "$SERVICE" ]] && command -v systemctl >/dev/null && systemctl cat "$SERVICE" >/dev/null 2>&1; then
    echo "==> Restarting $SERVICE"
    systemctl try-restart "$SERVICE"
elif [[ -z "$SERVICE" ]]; then
    echo "   service not restarted (SERVICE is empty)"
    TODO+=("Restart the server yourself (SERVICE is empty).")
else
    echo "   no systemd unit '$SERVICE'"
    TODO+=("Service: install deploy/examples/glpi-realtime.service (and sysusers.conf for its user), then systemctl enable --now $SERVICE (docs/install.md, step 3).")
fi

# --- Checks -------------------------------------------------------------------------------
# The configuration page's checks; reported only: an upgrade is not undone for a warning.
if [[ "$SKIP_PLUGIN_UPGRADE" != 1 && "${CHECK:-1}" == 1 ]]; then
    sleep 2 # the restarted server publishes its status in Valkey
    echo "==> Checks (bin/console plugins:realtime:check)"
    # shellcheck disable=SC2086
    rc=0
    runuser -u "$GLPI_USER" -- $PHP "$GLPI_DIR/bin/console" plugins:realtime:check || rc=$?
    # 1: warnings, 2: errors (Valkey, the web server, the server: what the checks say).
    if [[ $rc -ge 2 ]]; then
        TODO+=("Fix the errors the checks reported above; Setup > Plugins > Realtime shows them too, with how to fix (docs/install.md, steps 4 to 6).")
    elif [[ $rc -eq 1 ]]; then
        TODO+=("Have a look at the warnings the checks reported above.")
    fi
fi

# --- Summary ------------------------------------------------------------------------------
echo
if [[ -z "$OLD_VERSION" ]]; then
    echo "Installed glpi-realtime $NEW_VERSION."
elif [[ "$OLD_VERSION" == "$NEW_VERSION" ]]; then
    echo "Reinstalled glpi-realtime $NEW_VERSION."
else
    echo "Upgraded glpi-realtime from $OLD_VERSION to $NEW_VERSION (CHANGELOG.md says what changed)."
    notes=$("$ROOT/deploy/notes.sh" "$OLD_VERSION" "$NEW_VERSION" "$ROOT/CHANGELOG.md" || true)
    if [[ -n "$notes" ]]; then
        echo "Configuration to edit yourself since $OLD_VERSION:"
        sed 's/^/   /' <<<"$notes"
        TODO+=("Edit the configuration as listed above, then restart the server.")
    fi
fi
if [[ ${#TODO[@]} -eq 0 ]]; then
    echo "Nothing left to do: browsers pick up the new client on their next page load."
else
    echo "Left to do:"
    for t in "${TODO[@]}"; do echo " - $t"; done
fi
