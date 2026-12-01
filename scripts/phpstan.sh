#!/usr/bin/env bash
# Static analysis of the PHP plugin (PHPStan, part of scripts/test-all.sh), against the
# sources of each GLPI version the plugin supports: GLPI's classes, functions and
# constants come from its release archive (downloaded once, checked against its SHA-256,
# kept in the cache directory), not from hand-written stubs that could drift from GLPI.
# PHPStan itself is a development dependency (tools/phpstan, composer): nothing of this is
# part of the plugin archive. Needs composer (COMPOSER_BIN=... to point at another one).
#
# Environment: PHP (default php-legacy or php), GLPI_CACHE (default
# ${XDG_CACHE_HOME:-~/.cache}/glpi-realtime), PHPSTAN_MEMORY (default 1G).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PHP=${PHP:-$(command -v php-legacy || command -v php)}
COMPOSER_BIN=${COMPOSER_BIN:-$(command -v composer || true)}
CACHE=${GLPI_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/glpi-realtime}
TOOLS="$ROOT/tools/phpstan"

# The GLPI releases analysed against (the oldest supported branch and the newest):
# version and SHA-256 of glpi-<version>.tgz (GitHub release digest).
GLPI_RELEASES=(
    "11.0.13 bbecfa564867d1d93f08b15cd7aac87e4c7f0d4c4855bc1964f68db76f20f738"
    "12.0.2 028d9d275cf747600bbbefe072fd0724c1d4e7eee18378e696fea60a73d50359"
)

# The version composer.lock names (a no-op when already installed; composer is offline then).
if [[ -n "$COMPOSER_BIN" ]]; then
    # shellcheck disable=SC2086 # $COMPOSER_BIN may be "php composer.phar"
    (cd "$TOOLS" && $COMPOSER_BIN install --no-interaction --no-progress --quiet)
elif [[ ! -x "$TOOLS/vendor/bin/phpstan" ]]; then
    # Like cargo-deny in test-all.sh: optional on a workstation, required in the CI.
    if [[ -n "${CI:-}" ]]; then
        echo "!! composer is needed for PHPStan (tools/phpstan)" >&2
        exit 1
    fi
    echo "-- composer not installed: skipped (the CI's test job runs it; or set COMPOSER_BIN=\"php /path/to/composer.phar\")"
    exit 0
fi

mapfile -t strict < <(grep -rlE --include='*.php' '^declare\(strict_types=1\);' \
    "$ROOT/plugin/setup.php" "$ROOT/plugin/hook.php" "$ROOT/plugin/src" "$ROOT/plugin/ajax" "$ROOT/plugin/front" | sort)
[[ ${#strict[@]} -gt 0 ]] || { echo "!! no plugin file declares strict_types (expected some)" >&2; exit 1; }

failed=0
for release in "${GLPI_RELEASES[@]}"; do
    read -r version sha <<<"$release"
    dir="$CACHE/glpi-$version"
    if [[ ! -f "$dir/.complete" ]]; then
        echo "-- downloading GLPI $version (sources for the analysis, cached in $dir)"
        rm -rf "$dir" && mkdir -p "$dir"
        curl -sSfL --retry 3 -o "$dir.tgz" "https://github.com/glpi-project/glpi/releases/download/$version/glpi-$version.tgz"
        echo "$sha  $dir.tgz" | sha256sum -c --quiet - \
            || { rm -f "$dir.tgz"; echo "!! glpi-$version.tgz: unexpected SHA-256" >&2; exit 1; }
        tar -xzf "$dir.tgz" -C "$dir" --strip-components=1 glpi/src glpi/vendor
        rm -f "$dir.tgz"
        # GLPI defines its constants with Safe\define(), which PHPStan does not read as a
        # constant definition: the integer ones (rights, timestamps, message types) as plain
        # define() calls.
        { echo '<?php'; grep -E "^define\((\"|')[A-Z_]+(\"|'), -?[0-9]+\);" "$dir/src/autoload/constants.php"; } > "$dir/constants.php"
        touch "$dir/.complete"
    fi
    echo "-- PHPStan against GLPI $version"
    GLPI_SRC="$dir" "$PHP" "$TOOLS/vendor/bin/phpstan" analyse --no-progress \
        --configuration "$TOOLS/phpstan.neon" --memory-limit "${PHPSTAN_MEMORY:-1G}" || failed=1
    # strict_types turns a value of the wrong scalar type (GLPI 11's Session::haveRight()
    # returns an int, GLPI 12's typed signatures, mixed values from the database) into a
    # TypeError instead of a coercion: the files declaring it must pass the highest level,
    # where no mixed value reaches a typed parameter unchecked.
    echo "-- PHPStan, highest level, files with strict_types, against GLPI $version"
    GLPI_SRC="$dir" "$PHP" "$TOOLS/vendor/bin/phpstan" analyse --no-progress --level max \
        --configuration "$TOOLS/phpstan.neon" --memory-limit "${PHPSTAN_MEMORY:-1G}" \
        "${strict[@]}" || failed=1
done
exit "$failed"
