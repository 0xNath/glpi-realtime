#!/usr/bin/env bash
# Downloads nfpm (the packager of scripts/package.sh) into <dir>, checked against its
# published SHA-256: scripts/install-nfpm.sh <dir>   (then NFPM=<dir>/nfpm)
# Pinned like the CI's actions: a release at least two weeks old, bumped by hand.
set -euo pipefail
VERSION=2.49.2 # 2026-12-12
declare -A SUM=(
    [x86_64]=494554fc9105c0bcea5c5e8e6cb9b4ac155ff5b22f27501c9e9e8d8803ca1c15
    [aarch64]=c8fbda66464c76d0dff238ac6edbca5d818c14b333a10611f7dd9a492b7cefde
)
DIR="${1:?usage: scripts/install-nfpm.sh <dir>}"
ARCH=$(uname -m)
[[ -n "${SUM[$ARCH]:-}" ]] || { echo "!! no nfpm for $ARCH" >&2; exit 1; }
NAME="nfpm_${VERSION}_Linux_$([[ $ARCH == aarch64 ]] && echo arm64 || echo "$ARCH").tar.gz"
mkdir -p "$DIR"
curl -fsSL -o "$DIR/$NAME" "https://github.com/goreleaser/nfpm/releases/download/v$VERSION/$NAME"
echo "${SUM[$ARCH]}  $DIR/$NAME" | sha256sum --check --quiet
tar -xzf "$DIR/$NAME" -C "$DIR" nfpm
rm "$DIR/$NAME"
"$DIR/nfpm" --version | head -n1
