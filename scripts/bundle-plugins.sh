#!/usr/bin/env bash
# Assembles both plugins as a release ships them, each with the built view in web/ and the core for every platform at
# cores/<os>-<arch>/agent-pinboard[.exe]:
#   <out>/claude-desktop/  the Claude Code plugin, which picks the core for the platform from the plugin folder
#   <out>/paseo/           the Paseo plugin: the files of paseo/package.json, marked packaged and bundled
# Git stores the cores of both once, as the files are the same.
# Run from the repository root, with go and node on the PATH (nix develop) and nix for the view.
# Usage: scripts/bundle-plugins.sh <out>
set -euo pipefail
out=${1:?usage: $0 <out>}
claude=$out/claude-desktop paseo=$out/paseo
rm -rf "$out"
mkdir -p "$claude" "$paseo"

cp -r claude-desktop/. "$claude/"
node -p 'require("./paseo/package.json").files.join("\n")' | while read -r file; do
  cp -r "paseo/$file" "$paseo/"
done
cp paseo/README.md "$paseo/"
# Paseo compiles the source on install; these two files mark the copy as no dev plugin and with the cores beside it
echo 'export const PACKAGED = true;' > "$paseo/server/packaged.ts"
echo 'export const BUNDLED = true;' > "$paseo/server/bundled.ts"

view=$(nix build .#view --no-link --print-out-paths)
for plugin in "$claude" "$paseo"; do
  cp LICENSE "$plugin/LICENSE"
  cp -rL "$view" "$plugin/web"
  chmod -R u+w "$plugin/web"
done
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64 windows/amd64 windows/arm64; do
  os=${target%/*} arch=${target#*/} ext=
  [[ $os != windows ]] || ext=.exe
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -ldflags "-s -w" \
    -o "$claude/cores/$os-$arch/agent-pinboard$ext" .
done
cp -r "$claude/cores" "$paseo/cores"
