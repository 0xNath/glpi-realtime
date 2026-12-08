#!/usr/bin/env bash
# Tests of deploy/notes.sh (the upgrade notes deploy/install.sh prints), on a changelog of
# its own (the real one changes with every release).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1"; diff <(echo "$3") <(echo "$2") | sed 's/^/     /'; fail=1; fi; }
cat >"$T/CHANGELOG.md" <<'MD'
# Changelog

## Unreleased

- Something new.

Configuration: set `a` (unreleased).

## 0.3.0

- More.

Configuration: add `b`,
then restart.

## 0.2.0

- Nothing to edit.

## 0.1.0

Configuration: first.
MD
notes() { "$ROOT/deploy/notes.sh" "$1" "$2" "$T/CHANGELOG.md"; }
check "upgrade over several versions: their notes, oldest first, those up to the target" \
    "$(notes 0.0.9 0.3.0 | grep -v Unreleased)" "$(printf '0.1.0 — Configuration: first.\n0.3.0 — Configuration: add `b`,\nthen restart.')"
check "from the repository: the unreleased notes too" \
    "$(notes 0.2.0 0.3.0)" "$(printf '0.3.0 — Configuration: add `b`,\nthen restart.\nUnreleased — Configuration: set `a` (unreleased).')"
check "a version without notes: nothing" "$(notes 0.1.0 0.2.0 | grep -v Unreleased)" ""
check "same version: only unreleased ones" "$(notes 0.3.0 0.3.0)" "Unreleased — Configuration: set \`a\` (unreleased)."
check "versions compare as versions (0.10 after 0.9)" \
    "$(printf '## 0.10.0\n\nConfiguration: ten.\n\n## 0.9.0\n\nConfiguration: nine.\n' >"$T/v.md"; "$ROOT/deploy/notes.sh" 0.9.0 0.10.0 "$T/v.md")" "0.10.0 — Configuration: ten."
check "no changelog: nothing" "$("$ROOT/deploy/notes.sh" 0.1.0 0.2.0 "$T/none.md")" ""
check "notes.sh: Unreleased to Unreleased emits nothing" "$(notes Unreleased Unreleased)" ""
check "notes.sh: Configuration paragraph without trailing blank line stops at next heading" \
    "$(printf '## 0.2.0\n\nConfiguration: only two.\n## 0.1.0\n\n- Ordinary bullet.\n' >"$T/noblank.md"; "$ROOT/deploy/notes.sh" 0.1.0 0.2.0 "$T/noblank.md")" \
    "0.2.0 — Configuration: only two."
check "packaging/postinstall.sh: treats RPM count >= 2 (e.g. 3) as upgrade and warns on failed restart" \
    "$(grep -q -- '-ge 2' "$ROOT/packaging/postinstall.sh" && ! grep -q 'try-restart glpi-realtime.service >/dev/null 2>&1' "$ROOT/packaging/postinstall.sh" && echo ok || echo no)" "ok"
check "packaging/preinstall.sh: handles pre-existing glpi-realtime group" \
    "$(grep -q 'getent group glpi-realtime' "$ROOT/packaging/preinstall.sh" && echo ok || echo no)" "ok"
check "packaging/nfpm.yaml and Containerfile ship LICENSE" \
    "$(grep -q '/usr/share/licenses/glpi-realtime/LICENSE' "$ROOT/packaging/nfpm.yaml" && grep -q '/usr/share/licenses/glpi-realtime/LICENSE' "$ROOT/deploy/container/Containerfile" && echo ok || echo no)" "ok"

# deploy/install.sh refuses to upgrade a version older than the one it starts from; its
# check runs before the root check, so a refusal says why even without sudo.
installed() { # the plugin version found in a fake GLPI (empty: none)
    rm -rf "$T/glpi" && mkdir -p "$T/glpi/plugins/realtime"
    [[ -z "$1" ]] || echo "define('PLUGIN_REALTIME_VERSION', '$1');" >"$T/glpi/plugins/realtime/setup.php"
    GLPI_DIR="$T/glpi" "$ROOT/deploy/install.sh" 2>&1 | head -n1 || true
}
if [[ $EUID -ne 0 ]]; then
    check "install.sh: too old to upgrade" "$(installed 0.6.0)" \
        "!! glpi-realtime 0.6.0 is installed: upgrade to 0.9.1 first, then to $(sed -n "s/.*define('PLUGIN_REALTIME_VERSION', '\([^']*\)').*/\1/p" "$ROOT/plugin/setup.php") (docs/install.md, \"Upgrading\")"
    check "install.sh: 0.9.1 upgrades" "$(installed 0.9.1)" "!! run as root (sudo)"
    check "install.sh: versions compare as versions (0.10)" "$(installed 0.10.0)" "!! run as root (sudo)"
    check "install.sh: first install" "$(installed '')" "!! run as root (sudo)"
fi

# Static guards on deploy/install.sh safety invariants
check "install.sh: stages plugin in private mktemp -d with cp -a --no-dereference" \
    "$(grep -q 'mktemp -d .*\.realtime\.new\.' "$ROOT/deploy/install.sh" && grep -q 'cp -a --no-dereference' "$ROOT/deploy/install.sh" && echo ok || echo no)" "ok"
check "install.sh: supports configurable GLPI_ADMIN instead of hardcoded --username=glpi" \
    "$(grep -q -- '--username="\$GLPI_ADMIN"' "$ROOT/deploy/install.sh" && ! grep -q -- '--username=glpi\b' "$ROOT/deploy/install.sh" && echo ok || echo no)" "ok"
check "install.sh: checks GLPI_USER before replacing the server binary" \
    "$(awk '/GLPI_USER=/ && !u {u=NR} /# --- Server binary/ && !s {s=NR} END {print (u>0 && s>0 && u<s) ? "ok" : "no"}' "$ROOT/deploy/install.sh")" "ok"
check "install.sh: restores old plugin directory if mv fails" \
    "$(grep -q 'if ! mv -T "\$NEW" "\$GLPI_DIR/plugins/realtime"; then' "$ROOT/deploy/install.sh" && echo ok || echo no)" "ok"
check "install.sh: EXIT trap returns 0 when NEW is empty under set -euo pipefail" \
    "$(bash -c 'set -euo pipefail; eval "$(sed -n "/^cleanup_staging()/,/^}/p" "$1")"; NEW=""; trap cleanup_staging EXIT' _ "$ROOT/deploy/install.sh" && echo ok || echo fail)" "ok"
exit $fail
