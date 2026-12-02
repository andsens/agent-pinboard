#!/usr/bin/env bash
# Builds what a release ships, a core for every platform:
#   <out>/plugin/claude-desktop/  the Claude Code plugin, with the cores at cores/<os>-<arch>/pinboard[.exe]; it
#                                 picks the core for the platform from there
#   <out>/assets/                 the release assets: pinboard-<os>-<arch>.tar.gz each, with bin/pinboard[.exe] as
#                                 in the Nix package, and SHA256SUMS over them. A Paseo plugin from a Git install
#                                 downloads the asset of its platform from the release.
# Run from the repository root, with go on the PATH (nix develop).
# Usage: scripts/bundle-plugins.sh <out>
set -euo pipefail
out=${1:?usage: $0 <out>}
claude=$out/plugin/claude-desktop assets=$out/assets stage=$out/stage
rm -rf "$out"
mkdir -p "$claude" "$assets" "$stage"

cp -r claude-desktop/. "$claude/"
cp LICENSE "$claude/LICENSE"

for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  os=${target%/*} arch=${target#*/} ext=
  [[ $os != windows ]] || ext=.exe
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" \
    -o "$claude/cores/$os-$arch/pinboard$ext" .
  root=$stage/$os-$arch
  mkdir -p "$root/bin"
  cp "$claude/cores/$os-$arch/pinboard$ext" "$root/bin/"
  cp LICENSE "$root/"
  tar --format=ustar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
    -C "$root" -c bin LICENSE | gzip -n > "$assets/pinboard-$os-$arch.tar.gz"
done
rm -rf "$stage"
(cd "$assets" && sha256sum -- *.tar.gz > SHA256SUMS)
