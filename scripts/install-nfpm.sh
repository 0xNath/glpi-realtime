#!/usr/bin/env bash
# Downloads nfpm (the packager of scripts/package.sh) into <dir>, checked against its
# published SHA-256: scripts/install-nfpm.sh <dir>   (then NFPM=<dir>/nfpm)
# Pinned like the CI's actions: a release at least two weeks old, bumped by hand.
set -euo pipefail
VERSION=2.49.0 # 2026-11-12
declare -A SUM=(
    [x86_64]=2afaa5ffb5e3493402e31e7c67a5a1fb42133e3f66fc315ca0051934125561c7
    [aarch64]=d4eee71839e92c68cbd3b101640bad32d2856fc551acae0635be9118e48c9d9c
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
