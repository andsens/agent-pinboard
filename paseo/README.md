# Paseo bridge

The Paseo side of Pinboard (`docs/contracts.md`, section 7), as a Paseo plugin.

| Path | What |
|---|---|
| `shared/contracts.ts` | The board label, the MCP server name, the RPCs `core.url`, `pin.draft`, `pin.answer`, `pin.seen` and `pin.attachment`, the subscriptions `boards.watch` and `board.watch`, the settings |
| `shared/board/` | The board rules: a copy of `types.ts`, `logic.ts` and `pin-ui.ts` from `shared/board/` of the repo root, made by `npm run sync` |
| `server/core.ts` | Starting `pinboard serve` once (or a dev core from a checkout), reading its `listening` line, stopping it with the plugin; the base and MCP URLs |
| `server/checkout.ts`, `server/packaged.ts`, `server/version.ts` | Whether this copy is the dev plugin and the checkout it was installed from, or a Git install of a release and which one |
| `server/download.ts` | Downloading the core of a release for this platform into the cache, checked against `SHA256SUMS` |
| `server/boards.ts`, `server/sse.ts` | Following `GET /api/boards` and `/api/events` of the core |
| `server/board-feed.ts` | The board of each agent with an open board panel, fetched when it changes (`board.watch`) |
| `server/core-api.ts` | The calls the board panel makes through the plugin server: read a board, drafts, answers, seen, images |
| `server/labels.ts` | Mirroring board owners onto the label `pinboard.board`; a label set by hand is a transfer |
| `server/agents.ts` | Watching the agents of the daemon and their status, for the mirror and delivery |
| `server/deliver.ts` | Implicit Go: the queue of a board to its owner once the owner is idle and the board quiet for 3 seconds; flush, send, unflush on a failed send |
| `server/default-binary.ts`, `server/default-paseo.ts` | The core binary, which the Nix package replaces with a store path, and the last-resort paseo CLI, `paseo` on the PATH |
| `server/paseo-cli.ts` | Finding the paseo CLI of the Paseo app the daemon runs from; the backoff of failed label writes |
| `client/links.ts` | What a press on a link of a pin does: open an agent, open a URL outside, or copy the target |
| `client/board-panel.tsx` | The agent panel `board`: the board of that agent, drawn natively |
| `client/board/` | The native board: regions, pins, drafts and answers, pins that linger after they leave, seen reports, colours |
| `client/session-pills.ts` | One composer pill per agent that owns a board, following agents and boards |
| `client/pill-icon.tsx` | The pin icon, and the pin icon with the dot for a board with something unseen |
| `client/settings-screen.tsx` | Settings: binary, state directory, port, core URL, checkout, paseo CLI |
| `client/wait-for-plugin.ts` | Retrying an RPC while the plugin server starts |

Surfaces (`index.client.tsx`): the composer pill "Pinboard" on each agent that owns a board opens the agent panel
`board`; the Command Center item "Pinboard: this agent's board" does the same. The panel draws the board with React
Native components, so it works in every Paseo client: desktop, web, iOS and Android, on the daemon host or
remote. The board comes from the plugin server (`board.watch`), and drafts and answers go back through it to the
core. Image attachments come through the plugin server too (`pin.attachment`); one that can't be drawn says so. A
press on a link opens what Paseo can open: the agent of a `message` or `transcript` link that names an agent of this
daemon, a `url`, an `issue` or `commit` given as an http(s) URL, and a `commit` as `owner/repo@sha` on GitHub.
Everything else, such as a file path or an issue ID, goes to the clipboard with a toast: the plugin SDK (0.18) has no
call that opens a file of the host. The pill icon carries a dot while the board has a new pin or an update the user
hasn't seen. The settings screen sits under Settings > Plugins.

The plugin server starts a core of its own on the first RPC, subscription or agent launch, on `127.0.0.1:48790`
(setting Port; `0` for a free port, where the core takes the port named in `core.json` of its state directory
first, the one of the core before it). Every interactive agent gets the MCP server `pinboard` at
`<core>/mcp?agent=<agent ID>` in `agent.open.before`, and the base URL of the core as `PINBOARD_URL` in its
environment, for scripts (`docs/contracts.md`, section 6). The port stays the same across restarts of the core, plugin
reloads and the switch to the dev plugin and back, so that URL keeps working in open agents. When another program
holds the port, the core waits 5 seconds for it, then fails with an error naming the port, shown on the board and in
`paseo plugin logs`. When that program is a core of 0.2.x (its health is a bare `204` and it lists boards), the
error says so. Such a core was started by an older pinboard plugin of Paseo, in another daemon, or of Claude Code,
where it outlives the session, and an open session of that plugin starts it again: update the plugin there or close
the session first. The error then gives the command that ends the program listening on the port and no other core:
`fuser -k -TERM <port>/tcp` on Linux, `lsof -ti tcp:<port> -s tcp:LISTEN | xargs kill` on macOS, and in PowerShell
on Windows `Stop-Process -Id (Get-NetTCPConnection -LocalPort <port> -State Listen).OwningProcess`. A failed start
stands for 10 seconds: an agent launch or another use in that time gets the same error at once and starts no core.
A change of the settings Binary, State, Port or Checkout drops it.

One core serves a state directory at a time. The first start after the plugin loaded, and the next start on a state
directory whose core the plugin stopped, may find a core left on the directory: the core of a daemon that was
killed, or the core behind a Binary that is a script, which lives on when the script is stopped or has ended by
itself. The plugin asks that core to exit (`POST /api/exit` with the ID of `core.json`, once the health of the core
carries that ID) and starts once more. Any other start that finds another core on the directory fails, also the
start on a new directory after a change of the setting State, where the core is one somebody else started. It fails
with `<dir> is served by the core at <url> (pid <n>, version <version>)` and the hint "Another core serves the state
directory: the plugin is enabled under its other ID as well (pinboard and pinboard-dev), another Paseo daemon runs
it, or a core was started by hand or left behind. Disable that plugin, or stop that core with: <binary> stop --state
<dir>", on the board and in `paseo plugin logs`. `<binary>` is the core the plugin starts, by its path where it has
one, and both are quoted where the shell needs it (for PowerShell on Windows). With the plugin enabled under both
IDs, or in two daemons of one user, the one that loaded last has the core; the other shows that error and gives new
agents no pinboard, so enable only one of the two IDs.

The state directory is the setting State (a leading `~` is the home directory). With the setting empty it is `paseo`
in the state directory of pinboard: `$XDG_STATE_HOME/pinboard/paseo`, or `~/.local/state/pinboard/paseo` without that
variable; `~/Library/Application Support/pinboard/paseo` on macOS and `%LOCALAPPDATA%\pinboard\paseo` on Windows.
The plugin finds it by the rules of the core (`stateHome` in `server/core.ts`) and passes it as `--state`. It holds
`boards/` (one JSON file per board, image attachments in a folder per board), `answers/` (large answers saved as
files), `core.json`, and `lock`. The core of the Claude Code plugin is not in the way: it has a state directory of
its own, `claude-code/` beside this one. A second daemon of the same user would start its core on the same directory
and port, so give the plugin there a State and a Port of its own.

The pills and the panel go by the owners in the board list of the core; the label is a mirror, written with
`paseo agent update <agent> --label pinboard.board=<board>` because the plugin SDK (0.18) can't write labels.
The CLI is the setting Paseo CLI, else the one of the Paseo app the daemon runs from (`$PASEO_CLI`, then
`packages/cli/bin/paseo` in the app tree), else `paseo` on the PATH. Failed writes back off from 5 seconds up to 5
minutes, with one log line per step.

Queued answers go to the owner of the board without a Go button: when the owner is idle and the board has had no
answer change for 3 seconds, the plugin flushes the queue and sends it as one message. While the owner runs, the
answers wait in the core and can be taken back on the board. When answers stay queued all the same, type
`go pinboard` in the chat: the agent then takes every queued answer itself.

## Updating from 0.2.x

Up to 0.2.x the core of the plugin kept its state in the state directory of pinboard itself, with the boards of
Claude Code sessions among those of Paseo agents. It now keeps it in `paseo/` there. The boards and answer files of
earlier versions stay where they were and are not moved, so an agent starts without its earlier board and the pins
on it.

To keep them, move each board to the core of its host while no core runs: stop the core of this plugin with
`paseo plugin disable pinboard`, close the Claude Code sessions and stop the core of the Claude Code plugin
([claude-code/README.md](../claude-code/README.md), Stopping and uninstalling), and stop a core of 0.2.x that still runs (above).
A board is `boards/<board>.json`, with its image attachments in `boards/<board>/` and its large answers in
`answers/<board>/`. Its `owner`, near the top of the file, is the ID of the Paseo agent or of the Claude Code
session. Both are UUIDs and look alike: a Paseo agent is one that `paseo agent ls -a -g --json` lists, and a Claude
Code session has its transcript in `~/.claude/projects/<project>/<session ID>.jsonl`. These commands move each board
by that, in a POSIX shell with `paseo` on the PATH:

```sh
cd "${XDG_STATE_HOME:-$HOME/.local/state}/pinboard"   # macOS: cd "$HOME/Library/Application Support/pinboard"
agents=$(paseo agent ls -a -g --json)
for f in boards/*.json; do
  [ -e "$f" ] || continue
  b=$(basename "$f" .json)
  owner=$(sed -n 's/^  "owner": "\(.*\)",$/\1/p' "$f")
  if [ -n "$owner" ] && printf '%s' "$agents" | grep -qF "\"$owner\""; then to=paseo
  elif [ -n "$owner" ] && ls "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"/projects/*/"$owner".jsonl > /dev/null 2>&1; then to=claude-code
  else echo "$f stays: its owner (${owner:-none}) is no agent and no session found"; continue
  fi
  mkdir -p "$to/boards" "$to/answers"
  mv -n "$f" "$to/boards/"
  [ ! -d "boards/$b" ] || mv -n "boards/$b" "$to/boards/"
  [ ! -d "answers/$b" ] || mv -n "answers/$b" "$to/answers/"
done
```

A board of an agent that was deleted, of a session whose transcript is gone, or without an owner stays where it is,
where no core reads it, and the loop names it; move it by hand the same way to the host it belongs to. On Windows
the folders are the same under `%LOCALAPPDATA%\pinboard`. Then enable the plugin again. Answers sent before the move
name the files by their old paths.

## Shared board rules

The rules of the board (sections, order, the actions of each kind, the answer built from a draft, the icon row and its
labels) live in `shared/board/` of the repo root (`types.ts`, `logic.ts`, `pin-ui.ts`).
Paseo compiles only files inside the plugin, and the packaged plugin ships only this folder, so the plugin uses a copy
in `shared/board/` here. After a change to one of those files at the repo root, run `npm run sync` here;
`tests/board-sync.test.ts` fails while the copy is behind.

## Dev plugin

The checkout installs as a second plugin, `pinboard-dev`, beside the packaged
`pinboard`, and only one of the two is enabled at a time. From a checkout the plugin starts the core from that
checkout. It uses the same state directory as the packaged plugin, so boards, pins and queues carry over. The core is
built from the checkout inside `nix develop`, or is the binary in the setting Binary when that is set. A reload of the
plugin rebuilds and restarts the core.

Once:

```sh
paseo plugin install <checkout>/paseo --id pinboard-dev
```

Switch to the dev plugin, and back:

```sh
paseo plugin disable pinboard && paseo plugin enable pinboard-dev
paseo plugin disable pinboard-dev && paseo plugin enable pinboard
```

After a change to the plugin or the Go code: `paseo plugin reload pinboard-dev`. The core comes back on the
same port, so open agents keep the same MCP address. The plugin finds its checkout in the daemon config
(`$PASEO_HOME/config.json`, default `~/.paseo`); with several checkouts installed, name one in the setting Checkout.
The first start may take a few minutes while `nix develop` fetches Go; `paseo plugin logs pinboard-dev`
shows how it goes.

A core started by hand works too: run `./pinboard serve` in the repo root and put the URL it prints in the setting
Core URL. The plugin then starts no core, and follows that one once its `GET /api/health` answers as a pinboard core;
else the board shows `Core URL <url> is no pinboard core`. Without `--state` that core keeps its boards in the state
directory of pinboard, apart from those of the plugin core in `paseo/` there. Write the URL with an IP address or `localhost`: the core refuses a request
under any other host name, unless that name is the host of its `--listen`.

```sh
nix shell nixpkgs#nodejs
npm ci
npm run typecheck
npm test            # PINBOARD_BIN=/path/to/pinboard also runs tests/real-core.test.ts against a real core
npm run build       # bundles both entries to dist/ as a check of the import rules; Paseo compiles the source itself
```

Packaging: ship `paseo-plugin.json`, `OVERVIEW.md`, `index.client.tsx`, `index.server.ts`, `client/`, `server/` and
`shared/` (the `files` of `package.json`); all imports are the host's, so no `node_modules`. Replace
`server/packaged.ts` with `export const PACKAGED = true;`. `server/default-paseo.ts` may name a paseo CLI to use
when the Paseo app gives none. The Nix package replaces `server/default-binary.ts` with
`export const DEFAULT_BINARY = "<store path>/bin/pinboard";`.

## Release install

A Paseo without Nix installs the plugin from GitHub:

```sh
paseo plugin install github:andsens/pinboard:paseo
```

Paseo clones the repository, checks out the default branch `stable` and registers `paseo/` of that checkout as the
plugin folder, `$PASEO_HOME/plugins/<id>/<uuid>/checkout/paseo`. It compiles the TypeScript itself and runs no
`npm install`, as the manifest has no `build` commands. `paseo plugin update` moves to the head of `stable`, which
each release moves to a commit on top of its tag (docs/development.md, Releasing). Only those commits carry a
version, so an install with `--ref` of a tag has none and downloads no core.

Paseo tells a plugin neither the folder nor the ID it runs under, so the plugin looks itself up in the daemon config
(`$PASEO_HOME/config.json`, default `~/.paseo`) among the enabled plugins with the manifest ID `pinboard`. A
checkout among them makes it the dev plugin. Else, a folder under `$PASEO_HOME/plugins/` is a Git install: with the
setting Binary empty, the plugin downloads the core of its version (`server/version.ts`, which the release writes
into the commit it tags) from the GitHub release of that tag. It fetches `SHA256SUMS` and
`pinboard-<os>-<arch>.tar.gz`, checks the sum, and unpacks the archive into
`$XDG_CACHE_HOME/pinboard/cores/<version>/<os>-<arch>/` (`~/.cache` without it, `~/Library/Caches` on macOS,
`%LOCALAPPDATA%` on Windows), with the core at `bin/pinboard[.exe]`.
Later starts take the core from there. A Git install from a commit no release made has no version and says so on the
board. A checkout never downloads anything, even when a Git install is enabled beside it.

`PINBOARD_RELEASES_URL` in the environment of the daemon replaces the base URL of the releases,
`https://github.com/andsens/pinboard/releases/download`, for tests with fake releases. To try the path without
publishing anything: make a bare clone with a commit that sets `VERSION` on a branch `stable` as its `HEAD`, serve the
output of `scripts/bundle-plugins.sh <out>` under `/<version>/` with `python3 -m http.server`, start
a separate daemon with `PINBOARD_RELEASES_URL=http://127.0.0.1:<port> XDG_CACHE_HOME=<dir> paseo daemon run
--home <home>` (with `daemon.listen` and the State and Port settings of the plugin in `<home>` set apart from the daemon in use,
since one core serves a state directory),
then `paseo plugin install --home <home> file://<clone>:paseo` and start an agent.

Node fetches the archive, so macOS sets no quarantine flag on the core, and the Go linker signs the darwin-arm64 core
ad hoc, as macOS on arm requires.
