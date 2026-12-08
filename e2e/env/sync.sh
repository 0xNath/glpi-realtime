#!/usr/bin/env bash
# Copies this repository's plugin (and the test plugin e2e/env/rtseed) into the running
# disposable environment, in seconds instead of rebuilding it with up.sh:
#   (cd client && npm run build)   # after client/src changes: the bundle is plugin/public
#   e2e/env/sync.sh
# Replaces the files as deploy/install.sh lays them out (files removed here disappear
# there too), checks every copied file with cmp, resets PHP's opcache through a request
# (Apache's mod_php: the console's PHP has its own), then runs plugins:rtseed:load and
# plugins:rtseed:selftest.
# It does not run the plugin's install/upgrade: after a change of the database schema or
# of the version, start again with up.sh.
#
# Settings: COMPOSE [docker compose, else podman-compose], as up.sh.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
URL=https://localhost:8443
PLUGINS=/var/www/glpi/plugins
PLUGIN_FILES=(setup.php hook.php src ajax front locales public)
if [[ -z "${COMPOSE:-}" ]]; then
    if docker compose version >/dev/null 2>&1; then COMPOSE="docker compose"; else COMPOSE=podman-compose; fi
fi
# shellcheck disable=SC2086
compose() { $COMPOSE -f "$HERE/compose.yaml" "$@"; }
console() { compose exec -T glpi php bin/console "$@"; }
as_root() { compose exec -T -u root glpi "$@"; }
die() { echo "!! $*" >&2; exit 1; }
start=$(date +%s)

compose exec -T glpi true >/dev/null 2>&1 \
    || die "no disposable environment is running ($COMPOSE, $HERE/compose.yaml): start it with e2e/env/up.sh"
as_root test -f "$PLUGINS/realtime/setup.php" \
    || die "the plugin is not installed in the running environment (did up.sh finish?)"
if [[ ! -f "$ROOT/plugin/public/realtime.js" ]] ||
   [[ ! -f "$ROOT/plugin/public/realtime-worker.js" ]] ||
   [[ ! -f "$ROOT/plugin/public/realtime.css" ]] ||
   [[ ! -f "$ROOT/plugin/public/realtime-world.js" ]] ||
   [[ ! -f "$ROOT/plugin/public/realtime-world.css" ]] ||
   [[ -n "$(find "$ROOT/client/src" -newer "$ROOT/plugin/public/realtime.js" -print -quit)" ]] ||
   [[ -n "$(find "$ROOT/client/src" -newer "$ROOT/plugin/public/realtime-worker.js" -print -quit)" ]] ||
   [[ -n "$(find "$ROOT/client/src" -newer "$ROOT/plugin/public/realtime-world.js" -print -quit)" ]] ||
   [[ -n "$(find "$ROOT/client/src" -name '*.css' -newer "$ROOT/plugin/public/realtime.css" -print -quit)" ]] ||
   [[ -n "$(find "$ROOT/client/src" -name '*.css' -newer "$ROOT/plugin/public/realtime-world.css" -print -quit)" ]]; then
    die "plugin/public/realtime*.{js,css} is missing or older than client/src: run 'npm run build' in client/ first"
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# The plugin as deploy/install.sh installs it (root-owned, read-only for the web server),
# rtseed as the image does (www-data's).
echo "==> Copying plugin/ and e2e/env/rtseed into $PLUGINS"
mkdir -p "$WORK/src/realtime"
cp -r "${PLUGIN_FILES[@]/#/$ROOT/plugin/}" "$WORK/src/realtime/"
cp -r "$HERE/rtseed" "$WORK/src/rtseed"
# Extracted to a staging directory, then swapped in.
as_root sh -euc "rm -rf /tmp/rt-sync && mkdir /tmp/rt-sync"
tar -c -C "$WORK/src" realtime rtseed | as_root tar -x --no-same-owner -C /tmp/rt-sync -f -
as_root sh -euc "
    rm -rf $PLUGINS/realtime.sync $PLUGINS/rtseed.sync
    chown -R root:root /tmp/rt-sync/realtime
    chown -R www-data:www-data /tmp/rt-sync/rtseed
    find /tmp/rt-sync -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +
    mv /tmp/rt-sync/realtime $PLUGINS/realtime.sync
    mv /tmp/rt-sync/rtseed $PLUGINS/rtseed.sync
    rm -rf /tmp/rt-sync
    for p in realtime rtseed; do
        rm -rf $PLUGINS/\$p.old
        mv $PLUGINS/\$p $PLUGINS/\$p.old
        mv $PLUGINS/\$p.sync $PLUGINS/\$p
        rm -rf $PLUGINS/\$p.old
    done
"

# What the container has now, read back and compared file by file with the sources.
echo "==> Checking the copied files (cmp)"
mkdir "$WORK/back"
compose exec -T glpi tar -c -C "$PLUGINS" realtime rtseed | tar -x -C "$WORK/back"
(cd "$WORK/src" && find . -type f | sort) >"$WORK/src.list"
(cd "$WORK/back" && find . -type f | sort) >"$WORK/back.list"
diff "$WORK/src.list" "$WORK/back.list" >&2 || die "the container's file list differs from the sources (above: < sources, > container)"
checked=0
while IFS= read -r f; do
    cmp -s "$WORK/src/$f" "$WORK/back/$f" || die "differs in the container: ${f#./}"
    checked=$((checked + 1))
done <"$WORK/src.list"
echo "   $checked files identical"

# Apache runs PHP as a module: its opcache is not the console's, and may serve the old
# files for opcache.revalidate_freq seconds. A one-off script (random name, removed right
# after) resets it from inside Apache.
echo "==> Resetting Apache's PHP opcache"
reset="rt-opcache-reset-$(openssl rand -hex 8).php"
printf '<?php echo function_exists("opcache_reset") ? (opcache_reset() ? "reset" : "failed") : "no opcache";\n' \
    | as_root sh -c "cat > /var/www/glpi/public/$reset && chmod 644 /var/www/glpi/public/$reset"
answer=$(curl -ks --max-time 10 "$URL/$reset" || true)
as_root rm -f "/var/www/glpi/public/$reset"
case "$answer" in
    reset | "no opcache") echo "   opcache: $answer" ;;
    *) die "opcache reset through $URL/$reset answered: ${answer:-nothing}" ;;
esac

echo "==> Every class of the plugin, loaded in this GLPI (plugins:rtseed:load)"
loaded=$(console plugins:rtseed:load 2>&1) || { echo "$loaded" >&2; die "a class of plugin/src does not load in this GLPI (the last 'load' line names it)"; }
tail -n 1 <<<"$loaded"

echo "==> The plugin's database code against this GLPI (plugins:rtseed:selftest)"
selftest=$(console plugins:rtseed:selftest 2>&1) || { echo "$selftest" >&2; die "selftest failed (above)"; }
summary=$(tail -1 <<<"$selftest")
echo "Synced $checked files (plugin + rtseed) in $(($(date +%s) - start)) s, opcache ${answer}, $summary"
