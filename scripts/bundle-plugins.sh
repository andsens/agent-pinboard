#!/usr/bin/env bash
# Builds the assets of a release, a core for every platform, into <out>: pinboard-<os>-<arch>.tar.gz each, with
# bin/pinboard[.exe] as in the Nix package, and SHA256SUMS over them. The Paseo plugin and the Claude Code plugin of a
# release download the asset of their platform from the release on first start. The Claude Code plugin reads an
# asset in one piece of at most 4 MiB, so a larger asset fails the build.
# Run from the repository root, with go on the PATH (nix develop).
# Usage: scripts/bundle-plugins.sh <out>
set -euo pipefail
out=${1:?usage: $0 <out>}
stage=$out/stage
max=$((4 * 1024 * 1024))
rm -rf "$out"
mkdir -p "$stage"

for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  os=${target%/*} arch=${target#*/} ext=
  [[ $os != windows ]] || ext=.exe
  root=$stage/$os-$arch
  mkdir -p "$root/bin"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" -o "$root/bin/pinboard$ext" .
  cp LICENSE "$root/"
  asset=$out/pinboard-$os-$arch.tar.gz
  tar --format=ustar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
    -C "$root" -c bin LICENSE | gzip -n > "$asset"
  size=$(wc -c < "$asset")
  if ((size > max)); then
    echo "$asset has $size bytes, over the 4 MiB the Claude Code plugin downloads in one piece" >&2
    exit 1
  fi
done
rm -rf "$stage"
(cd "$out" && sha256sum -- *.tar.gz > SHA256SUMS)
