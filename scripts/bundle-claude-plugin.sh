#!/usr/bin/env bash
# Assembles the Claude Code plugin as a release ships it: <out>/claude-desktop/ with the plugin's files, the built
# view in web/, and the core for every platform the plugin finds at cores/<os>-<arch>/agent-pinboard[.exe].
# Run from the repository root, with go on the PATH (nix develop) and nix for the view.
# Usage: scripts/bundle-claude-plugin.sh <out>
set -euo pipefail
out=${1:?usage: $0 <out>}
plugin=$out/claude-desktop
rm -rf "$out"
mkdir -p "$plugin"
cp -r claude-desktop/. "$plugin/"
cp LICENSE "$plugin/LICENSE"
view=$(nix build .#view --no-link --print-out-paths)
cp -rL "$view" "$plugin/web"
chmod -R u+w "$plugin/web"
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  os=${target%/*} arch=${target#*/} ext=
  [[ $os != windows ]] || ext=.exe
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" \
    -o "$plugin/cores/$os-$arch/agent-pinboard$ext" .
done
