#!/usr/bin/env bash
# Installs the server's packages (scripts/package.sh) in fresh Debian, Ubuntu and AlmaLinux
# containers and checks what they promise (docs/install.md, "With packages"): the binary,
# its user, a configuration created only when there is none, an upgrade that keeps it, a
# removal that keeps it, a manual installation left as it was, and deploy/install.sh
# leaving the packaged binary alone.
#   scripts/check-packages.sh dist/glpi-realtime_<v>_amd64.deb dist/glpi-realtime-<v>-1.x86_64.rpm
# Needs Docker or Podman (CONTAINER=...). Exit code 1 on the first failure.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEB="$(realpath "${1:?usage: scripts/check-packages.sh <deb> <rpm>}")"
RPM="$(realpath "${2:?usage: scripts/check-packages.sh <deb> <rpm>}")"
if [[ -z "${CONTAINER:-}" ]]; then
    if command -v docker >/dev/null; then CONTAINER=docker; else CONTAINER=podman; fi
fi
image() { awk -v n="$1" '$1 == "FROM" && $3 == "AS" && $4 == n { print $2 }' "$ROOT/scripts/examples-images/Dockerfile"; }
VERSION=$(sed -n "s/.*define('PLUGIN_REALTIME_VERSION', '\([^']*\)').*/\1/p" "$ROOT/plugin/setup.php")
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# What runs inside each container, as root, without network: $1 deb or rpm, $2 a scenario.
cat > "$TMP/scenario.sh" <<'SH'
set -eu
kind=$1 scenario=$2 pkg=/pkg/package
fail() { echo "FAIL: $*" >&2; exit 1; }
if [ "$kind" = deb ]; then
    install_() { dpkg -i "$pkg" 2>&1; }
    upgrade() { dpkg -i "$pkg" 2>&1; }
    remove() { dpkg -r glpi-realtime 2>&1; }
else
    install_() { rpm -i "$pkg" 2>&1; }
    upgrade() { rpm -U --replacepkgs "$pkg" 2>&1; }
    remove() { rpm -e glpi-realtime 2>&1; }
fi
perm() { stat -c '%U:%G %a' "$1"; }

case "$scenario" in
fresh)
    out=$(install_)
    echo "$out"
    /usr/bin/glpi-realtime --version | grep -q "$VERSION" || fail "binary version"
    getent passwd glpi-realtime >/dev/null || fail "no system user"
    [ "$(perm /etc/glpi-realtime/config.toml)" = "root:glpi-realtime 640" ] || fail "config: $(perm /etc/glpi-realtime/config.toml)"
    [ "$(perm /etc/glpi-realtime)" = "root:glpi-realtime 750" ] || fail "config dir: $(perm /etc/glpi-realtime)"
    same() { [ "$(sha256sum < "$1")" = "$(sha256sum < "$2")" ]; } # coreutils: no diffutils in AlmaLinux's image
    same /etc/glpi-realtime/config.toml /usr/share/glpi-realtime/config.toml.example || fail "config is not the example"
    grep -q '^ExecStart=/usr/bin/glpi-realtime ' /usr/lib/systemd/system/glpi-realtime.service || fail "unit"
    ! grep -q '^SupplementaryGroups=' /usr/lib/systemd/system/glpi-realtime.service || fail "unit sets groups"
    [ -f /usr/lib/sysusers.d/glpi-realtime.conf ] || fail "sysusers"
    [ -f /usr/share/licenses/glpi-realtime/LICENSE ] || fail "missing LICENSE"
    echo "$out" | grep -q "installed, not started" || fail "no next steps"
    # Upgrade (same package again): the administrator's configuration stays.
    echo "# edited by the administrator" >> /etc/glpi-realtime/config.toml
    out=$(upgrade)
    grep -q "edited by the administrator" /etc/glpi-realtime/config.toml || fail "upgrade replaced the configuration"
    ! echo "$out" | grep -q "installed, not started" || fail "next steps on upgrade"
    # Removal: the binary goes, the configuration and the user stay.
    remove >/dev/null
    [ ! -e /usr/bin/glpi-realtime ] || fail "binary left"
    grep -q "edited by the administrator" /etc/glpi-realtime/config.toml || fail "removal deleted the configuration"
    getent passwd glpi-realtime >/dev/null || fail "removal deleted the user"
    ;;
manual)
    # A manual installation (docs/install.md, steps 2-3) before the package.
    useradd --system --no-create-home --shell /usr/sbin/nologin glpi-realtime
    install -d -m 750 -o root -g glpi-realtime /etc/glpi-realtime
    echo 'manual = true' > /etc/glpi-realtime/config.toml
    chmod 600 /etc/glpi-realtime/config.toml
    mkdir -p /etc/systemd/system /usr/local/bin
    echo '[Service]' > /etc/systemd/system/glpi-realtime.service
    printf '#!/bin/sh\necho manual\n' > /usr/local/bin/glpi-realtime && chmod 755 /usr/local/bin/glpi-realtime
    out=$(install_)
    echo "$out"
    [ "$(cat /etc/glpi-realtime/config.toml)" = "manual = true" ] || fail "manual configuration changed"
    [ "$(perm /etc/glpi-realtime/config.toml)" = "root:root 600" ] || fail "manual configuration's mode changed"
    [ "$(cat /etc/systemd/system/glpi-realtime.service)" = "[Service]" ] || fail "manual unit changed"
    [ "$(/usr/local/bin/glpi-realtime)" = manual ] || fail "manual binary changed"
    echo "$out" | grep -q "/etc/systemd/system/glpi-realtime.service (a manual installation) overrides" || fail "no word about the manual unit"
    echo "$out" | grep -q "/usr/local/bin/glpi-realtime (a manual installation)" || fail "no word about the manual binary"
    ! echo "$out" | grep -q "installed, not started" || fail "next steps over a manual installation"
    ;;
installsh)
    # deploy/install.sh, from a release-like tree, with the package installed: the plugin
    # only (SERVER=auto sees the package), the binary left to the package.
    install_ >/dev/null
    mkdir -p /tmp/rel /tmp/glpi/bin /tmp/glpi/files /tmp/glpi/plugins
    cp -r /src/plugin /src/deploy /tmp/rel/
    printf '#!/bin/sh\nexit 0\n' > /tmp/glpi/bin/console
    out=$(GLPI_DIR=/tmp/glpi SKIP_PLUGIN_UPGRADE=1 CHECK=0 SERVICE= RELOAD_PHP=true bash /tmp/rel/deploy/install.sh 2>&1) || { echo "$out"; fail "install.sh"; }
    echo "$out"
    echo "$out" | grep -q "provided by a distribution package" || fail "install.sh did not see the package"
    [ ! -e /usr/local/bin/glpi-realtime ] || fail "install.sh installed a second binary"
    [ -f /tmp/glpi/plugins/realtime/setup.php ] || fail "plugin not installed"
    ;;
esac
echo "scenario $scenario: ok"
SH

check() { # check <label> <image> <deb|rpm> <package> <scenario>
    local label=$1 image=$2 kind=$3 pkg=$4 scenario=$5 out
    if out=$("$CONTAINER" run --rm --network none -e "VERSION=$VERSION" \
        -v "$pkg:/pkg/package:ro" -v "$TMP/scenario.sh:/scenario.sh:ro" -v "$ROOT:/src:ro" \
        "$image" sh /scenario.sh "$kind" "$scenario" 2>&1); then
        echo "ok   $label"
    else
        echo "FAIL $label" >&2
        echo "$out" | tail -25 >&2
        exit 1
    fi
}

for distro in debian ubuntu; do
    img=$(image "$distro")
    check "$distro: install, upgrade keeps the configuration, removal keeps it" "$img" deb "$DEB" fresh
    check "$distro: a manual installation is left as it was" "$img" deb "$DEB" manual
    check "$distro: deploy/install.sh leaves the packaged binary alone" "$img" deb "$DEB" installsh
done
img=$(image almalinux)
check "almalinux: install, upgrade keeps the configuration, removal keeps it" "$img" rpm "$RPM" fresh
check "almalinux: a manual installation is left as it was" "$img" rpm "$RPM" manual
check "almalinux: deploy/install.sh leaves the packaged binary alone" "$img" rpm "$RPM" installsh
