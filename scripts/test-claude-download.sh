#!/usr/bin/env bash
# Runs the first-start download of the Claude Code plugin for real, against a fake release on 127.0.0.1: the assets
# of scripts/bundle-plugins.sh served under /v0.0.0-e2e/, a copy of claude-code/ with that version in plugin.json,
# and a headless `claude -p` in a config folder of its own (no login needed: the plugin starts the core before the
# session asks the model), with a state directory of its own so a running core stays untouched. Checks the core lands
# in the cache and listens, that a second start downloads nothing, and that a wrong checksum starts no core.
# On Linux x86-64, from the repository root, with go, jq, python3 and claude on the PATH (nix develop, plus claude).
# Usage: scripts/test-claude-download.sh [<assets>]
set -euo pipefail
work=$(mktemp -d)
http_pid=
stop_cores() {
  local exe
  for exe in /proc/[0-9]*/exe; do
    [[ $(readlink "$exe" 2>/dev/null) == "$work"/cache/* ]] || continue
    exe=${exe#/proc/}
    kill "${exe%/exe}" 2>/dev/null || true
  done
}
cleanup() {
  stop_cores
  [[ -z $http_pid ]] || kill "$http_pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

assets=${1:-}
if [[ -z $assets ]]; then
  assets=$work/assets
  scripts/bundle-plugins.sh "$assets"
fi
tag=v0.0.0-e2e http_port=48798
mkdir -p "$work/releases/$tag" "$work/config"
cp "$assets"/* "$work/releases/$tag/"
cp -r claude-code "$work/plugin"
# Port 0 as the default of the copy: the test leaves the fixed port of the plugin alone
jq '.version = "0.0.0-e2e" | .userConfig.port.default = 0' claude-code/.claude-plugin/plugin.json \
  > "$work/plugin/.claude-plugin/plugin.json"
python3 -m http.server "$http_port" --bind 127.0.0.1 --directory "$work/releases" > "$work/http.log" 2>&1 &
http_pid=$!
sleep 1

binary=$work/cache/pinboard/cores/$tag/linux-amd64/bin/pinboard
start() {
  (cd "$work" && env -u CLAUDE_CODE_PLUGIN_DIRS -u PINBOARD_URL -u PASEO_AGENT_ID CLAUDE_CONFIG_DIR="$work/config" \
    XDG_CACHE_HOME="$work/cache" XDG_STATE_HOME="$work/state" PINBOARD_RELEASES_URL="http://127.0.0.1:$http_port" \
    timeout 120 claude -p hi --plugin-dir "$work/plugin" --debug-file "$work/debug.log" > /dev/null 2>&1) || true
}
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
# Whether the core that the core.json of the state directory names answers
core_answers() {
  local url
  url=$(jq -er .url "$work/state/pinboard/claude-code/core.json" 2>/dev/null) || return 1
  curl -fsS "$url/api/boards" > /dev/null 2>&1
}

start
[[ -x $binary ]] || fail "no core at $binary"
tar -xzOf "$work/releases/$tag/pinboard-linux-amd64.tar.gz" bin/pinboard | cmp -s - "$binary" ||
  fail "the core in the cache differs from the asset"
core_answers || fail "the core doesn't answer at the URL in core.json"
echo "ok: downloaded, checked and started the core"

stop_cores
: > "$work/http.log"
start
[[ ! -s $work/http.log ]] || fail "a second start downloaded again"
core_answers || fail "the cached core doesn't answer"
echo "ok: a second start takes the core from the cache"

stop_cores
rm -rf "$work/cache/pinboard"
sed -i "/linux-amd64/s/^[0-9a-f]*/$(printf '%064d' 0)/" "$work/releases/$tag/SHA256SUMS"
start
[[ ! -e $binary ]] || fail "a core with a wrong checksum landed in the cache"
grep -q "no core of $tag: .*SHA256SUMS says.*Binary" "$work/debug.log" || fail "no toast about the checksum"
! core_answers || fail "a core runs despite the checksum"
echo "ok: a wrong checksum starts nothing and points at Binary"
