#!/usr/bin/env bash
# Builds what a release ships, a core for every platform with the built view:
#   <out>/plugin/claude-desktop/  the Claude Code plugin, with the view in web/ and the cores at
#                                 cores/<os>-<arch>/agent-pinboard[.exe]; it picks the core for the platform from there
#   <out>/assets/                 the release assets: agent-pinboard-<os>-<arch>.tar.gz each, with bin/agent-pinboard[.exe]
#                                 and share/agent-pinboard/web/ as in the Nix package, and SHA256SUMS over them. A Paseo
#                                 plugin from a Git install downloads the asset of its platform from the release.
# Run from the repository root, with go and node on the PATH (nix develop) and nix for the view.
# Usage: scripts/bundle-plugins.sh <out>
set -euo pipefail
out=${1:?usage: $0 <out>}
claude=$out/plugin/claude-desktop assets=$out/assets stage=$out/stage
rm -rf "$out"
mkdir -p "$claude" "$assets" "$stage"

cp -r claude-desktop/. "$claude/"
cp LICENSE "$claude/LICENSE"
view=$(nix build .#view --no-link --print-out-paths)
cp -rL "$view" "$claude/web"
chmod -R u+w "$claude/web"

for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  os=${target%/*} arch=${target#*/} ext=
  [[ $os != windows ]] || ext=.exe
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" \
    -o "$claude/cores/$os-$arch/agent-pinboard$ext" .
  root=$stage/$os-$arch
  mkdir -p "$root/bin" "$root/share/agent-pinboard"
  cp "$claude/cores/$os-$arch/agent-pinboard$ext" "$root/bin/"
  cp -r "$claude/web" "$root/share/agent-pinboard/web"
  cp LICENSE "$root/"
  tar --format=ustar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 \
    -C "$root" -c bin share LICENSE | gzip -n > "$assets/agent-pinboard-$os-$arch.tar.gz"
done
rm -rf "$stage"
(cd "$assets" && sha256sum -- *.tar.gz > SHA256SUMS)
