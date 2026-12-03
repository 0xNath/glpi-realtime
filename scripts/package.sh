#!/usr/bin/env bash
# Builds the server's distribution packages (.deb, .rpm) with nfpm (packaging/nfpm.yaml):
#   scripts/package.sh <binary> [arch]     arch: x86_64 (default: this machine's) or aarch64
# into dist/: glpi-realtime_<version>_<amd64|arm64>.deb, glpi-realtime-<version>-1.<arch>.rpm.
# NFPM: the nfpm command (default: nfpm). The unit is deploy/examples/glpi-realtime.service
# made into a package's: /usr/bin, and no groups (each system's own, added with systemctl edit).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$(realpath "${1:?usage: scripts/package.sh <glpi-realtime binary> [x86_64|aarch64]}")"
ARCH="${2:-$(uname -m)}"
NFPM="${NFPM:-nfpm}"
case "$ARCH" in
    x86_64) NFPM_ARCH=amd64 ;;
    aarch64) NFPM_ARCH=arm64 ;;
    *) echo "!! unknown arch $ARCH" >&2; exit 1 ;;
esac
VERSION=$(sed -n "s/.*define('PLUGIN_REALTIME_VERSION', '\([^']*\)').*/\1/p" "$ROOT/plugin/setup.php")
[[ -n "$VERSION" ]] || { echo "!! no version in plugin/setup.php" >&2; exit 1; }

BUILD="$(mktemp -d)"
trap 'rm -rf "$BUILD"' EXIT
# The example's unit, for a package.
sed -e 's|/usr/local/bin/glpi-realtime|/usr/bin/glpi-realtime|g' \
    -e '/^# Copy to \/etc\/systemd\/system\//,/^#   systemctl daemon-reload/d' \
    -e '/^# Groups: Valkey/,/^SupplementaryGroups=/c\
# Groups: Valkey'"'"'s socket group and the web server'"'"'s (listen.group in config.toml), added\
# without editing this file:  systemctl edit glpi-realtime\
#   [Service]\
#   SupplementaryGroups=www-data valkey' \
    "$ROOT/deploy/examples/glpi-realtime.service" > "$BUILD/glpi-realtime.service"
# What the edits must have done (the example changed: adapt the expressions above).
! grep -q '/usr/local' "$BUILD/glpi-realtime.service" || { echo "!! unit: /usr/local left" >&2; exit 1; }
! grep -q '^SupplementaryGroups=' "$BUILD/glpi-realtime.service" || { echo "!! unit: groups left" >&2; exit 1; }
grep -q '^ExecStart=/usr/bin/glpi-realtime ' "$BUILD/glpi-realtime.service" || { echo "!! unit: no ExecStart" >&2; exit 1; }

# nfpm expands no variable in file paths: the configuration, with its values.
sed -e "s|\${NFPM_ARCH}|$NFPM_ARCH|g" -e "s|\${VERSION}|$VERSION|g" -e "s|\${BIN}|$BIN|g" -e "s|\${BUILD}|$BUILD|g" \
    "$ROOT/packaging/nfpm.yaml" > "$BUILD/nfpm.yaml"
! grep -q '\${' "$BUILD/nfpm.yaml" || { echo "!! packaging/nfpm.yaml: a variable left" >&2; exit 1; }

mkdir -p "$ROOT/dist"
cd "$ROOT"
for packager in deb rpm; do
    $NFPM package --config "$BUILD/nfpm.yaml" --packager "$packager" --target dist/
done
ls -l dist/*.deb dist/*.rpm
