#!/usr/bin/env bash
# Runs several real Claude Code sessions at once against one temporary state directory, with no model call, and
# checks what they left: the run the tests of the plugin can't make, since each session is a process of its own.
#
#   CLAUDE=/path/to/claude scripts/multi-session.sh      (Claude Code 2.1.334 or newer; `claude` when unset)
#
# Each session loads a copy of the plugin and scripts/driver, whose /drive command calls the tools. The copy is
# renamed to `pinboardtest`: a plugin installed through managed settings shuts out a --plugin-dir copy of its own
# name. It reads another variable than PASEO_AGENT_ID for standing down, and PASEO_AGENT_ID is set, so that an
# installed pinboard plugin stays out of the run and contacts nothing. Nothing outside the temporary directory is
# written, and no port is contacted.
#
# Three rounds: sessions pinning on their own boards while one claims; sessions pinning at full speed while others
# try to claim their boards; a start beside a board file and a marker that a cut-off write left torn long ago.
set -euo pipefail

claude=${CLAUDE:-claude}
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

copy=$tmp/plugin
mkdir -p "$copy"
cp -r "$here/../.claude-plugin" "$here/../hooks" "$here/../types" "$copy/"
sed -i "s/const PLUGIN = 'pinboard'/const PLUGIN = 'pinboardtest'/; s/plugin: 'pinboard'/plugin: 'pinboardtest'/g; s/'PASEO_AGENT_ID'/'PINBOARD_TEST_STAND_DOWN'/" "$copy/hooks/register.tsx"
sed -i 's/"name": "pinboard"/"name": "pinboardtest"/' "$copy/.claude-plugin/plugin.json"
sed -i 's/^    pinboard: {/    pinboardtest: {/' "$copy/types/index.d.ts"

# Starts one session in the background: session NAME ROLE [VAR=value...]
session() {
  local name=$1 role=$2
  shift 2
  (
    cd "$tmp"
    env PASEO_AGENT_ID=multi-session XDG_STATE_HOME="$tmp/$round/state" DRIVE_DIR="$tmp/$round" DRIVE_START="$begin" \
      DRIVE_TOOLS=mcp__pinboardtest__ DRIVE_ID="$name" DRIVE_ROLE="$role" "$@" \
      timeout 110 "$claude" -p /drive --plugin-dir "$copy" --plugin-dir "$here/driver" </dev/null >"$tmp/$round/out-$name" 2>&1
  ) &
}

# Begins a round: round NAME
round() {
  round=$1
  mkdir -p "$tmp/$round/state/pinboard/claude-code"
  begin=$(($(date +%s%3N) + 15000))
}

round own
session A pin DRIVE_N=60
session B pin DRIVE_N=60
session C pin DRIVE_N=60
session D claim DRIVE_FROM=A DRIVE_WAIT=2
wait

round busy
session A pin DRIVE_N=400
session B pin DRIVE_N=400
session D claim DRIVE_FROM=A
session E claim DRIVE_FROM=B
wait

round torn
boards=$tmp/torn/state/pinboard/claude-code/boards
mkdir -p "$boards" "$tmp/torn/state/pinboard/claude-code/owners"
printf '#pinboard 5000 0123456789abcdef\n{"id":"b-torn01","owner":"gone","pins":[' >"$boards/b-torn01.json"
printf '#pinboard 8 01234567' >"$tmp/torn/state/pinboard/claude-code/owners/0123456789abcdef"
touch -d '10 minutes ago' "$boards/b-torn01.json" "$tmp/torn/state/pinboard/claude-code/owners/0123456789abcdef"
session A pin DRIVE_N=5
session B pin DRIVE_N=5
wait

python3 - "$tmp" <<'PY'
import glob, json, os, sys

tmp = sys.argv[1]
failed = []


def check(what, ok):
    print(("ok    " if ok else "FAIL  ") + what)
    if not ok:
        failed.append(what)


def reports(name):
    out = {}
    for path in glob.glob(f"{tmp}/{name}/report-*.json"):
        r = json.load(open(path))
        out[r["id"]] = r
    return out


def boards(name):
    out = {}
    for path in glob.glob(f"{tmp}/{name}/state/pinboard/claude-code/boards/*.json"):
        text = open(path).read()
        head, _, body = text.partition("\n")
        whole = head.startswith("#pinboard ") and len(body) == int(head.split()[1])
        check(f"{name}: {os.path.basename(path)} is whole in its frame", whole)
        if whole:
            b = json.loads(body)
            out[b["id"]] = b
    return out


def pins(b):
    return [p["summary"] for p in b["pins"]]


for name, n, pinners in (("own", 60, "ABC"), ("busy", 400, "AB")):
    r, b = reports(name), boards(name)
    check(f"{name}: every session reported", all(k in r for k in pinners))
    acked = sum(sum(r[k]["boards"].values()) for k in pinners if k in r)
    check(f"{name}: every pin was acknowledged ({acked})", acked == n * len(pinners) and not any(r[k]["errors"] for k in pinners if k in r))
    on_boards = [s for x in b.values() for s in pins(x)]
    check(f"{name}: every acknowledged pin is on a board, once ({len(on_boards)})", sorted(on_boards) == sorted(f"{k} {i}" for k in pinners for i in range(n)))
    check(f"{name}: no pin ID twice on a board", all(len({p['id'] for p in x['pins']}) == len(x["pins"]) for x in b.values()))
    for k in [k for k in r if r[k]["role"] == "claim"]:
        claim = r[k]["claim"]
        if "error" in claim:
            check(f"{name}: the claim of {k} was refused as busy and moved nothing", "busy" in claim["error"] and b[r[k]["claimed"]].get("owner") != r[k]["session"])
        else:
            check(f"{name}: the claim of {k} moved the board with its pins", b[r[k]["claimed"]].get("owner") == r[k]["session"] and claim.get("pins") == len(b[r[k]["claimed"]]["pins"]))

r = reports("torn")
state = f"{tmp}/torn/state/pinboard/claude-code"
aside = sorted(os.listdir(f"{state}/torn")) if os.path.isdir(f"{state}/torn") else []
check(f"torn: the board file and the marker are set aside, once each ({aside})", len(aside) == 2 and aside[0].startswith("boards-b-torn01.json-") and aside[1].startswith("owners-0123456789abcdef-"))
check("torn: neither is left in its place", not os.path.exists(f"{state}/boards/b-torn01.json") and not os.path.exists(f"{state}/owners/0123456789abcdef"))
check("torn: both sessions pinned on boards of their own", all(k in r and sum(r[k]["boards"].values()) == 5 for k in "AB"))
b = boards("torn")
check("torn: two boards of five pins", sorted(len(x["pins"]) for x in b.values()) == [5, 5])

for name in ("own", "busy", "torn"):
    for path in glob.glob(f"{tmp}/{name}/out-*"):
        out = open(path).read()
        check(f"{name}: {os.path.basename(path)} ran the driver", "done" in out)

sys.exit(1 if failed else 0)
PY
