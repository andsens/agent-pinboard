# Paseo bridge

The Paseo side of Pinboard (`docs/contracts.md`, section 7), as a Paseo plugin. The plugin server keeps the boards
itself with the board library of `board/`, and gives every agent the pinboard tools. It starts no other process.

| Path | What |
|---|---|
| `shared/contracts.ts` | The board label, the RPCs `store.state`, `pin.draft`, `pin.answer`, `pin.seen` and `pin.attachment`, the subscriptions `boards.watch` and `board.watch`, the settings |
| `shared/board/` | The board rules for the client: a copy of `types.ts`, `logic.ts` and `pin-ui.ts` from `shared/board/` of the repo root, made by `npm run sync` |
| `server/board/` | The board library: a copy of `board/src` and `board/node/storage.ts`, made by `scripts/sync-board.mjs` at the repo root. Generated; edit `board/` |
| `server/state.ts` | The state directory of the boards |
| `server/leftover-core.ts` | The update path from 0.3.0: stopping a core that still runs on the state directory |
| `server/tools.ts` | The twelve tools as agent tools named `pinboard_<name>`, and the instructions for agents |
| `server/boards.ts` | The board list, read again after each change of the store |
| `server/board-feed.ts` | The board of each agent with an open board panel, read when it changes (`board.watch`) |
| `server/labels.ts` | Mirroring board owners onto the label `pinboard.board`; a label set by hand is a transfer |
| `server/names.ts` | Naming each board after the session that owns it |
| `server/agents.ts` | Watching the agents of the daemon and their status, for the mirrors and delivery |
| `server/deliver.ts` | Implicit Go: the queue of a board to its owner once the owner is idle and the board quiet for 3 seconds; flush, send, unflush on a failed send |
| `server/paseo-cli.ts`, `server/default-paseo.ts` | Finding the paseo CLI of the Paseo app the daemon runs from, else `paseo` on the PATH; the backoff of failed label writes |
| `server/version.ts` | The release of this copy, which the release workflow writes; named in the log |
| `client/links.ts` | What a press on a link of a pin does: open an agent, open a URL outside, or copy the target |
| `client/board-panel.tsx` | The agent panel `board`: the board of that agent, drawn natively |
| `client/board/` | The native board: regions, pins, drafts and answers, pins that linger after they leave, seen reports, colours |
| `client/session-pills.ts` | One composer pill per agent that owns a board, following agents and boards |
| `client/pill-icon.tsx` | The pin icon, and the pin icon with the dot for a board with something unseen |
| `client/settings-screen.tsx` | Settings: state directory, paseo CLI |
| `client/wait-for-plugin.ts` | Retrying an RPC while the plugin server starts |

Surfaces (`index.client.tsx`): the composer pill "Pinboard" on each agent that owns a board opens the agent panel
`board`; the Command Center item "Pinboard: this agent's board" does the same. The panel draws the board with React
Native components, so it works in every Paseo client: desktop, web, iOS and Android, on the daemon host or
remote. The board comes from the plugin server (`board.watch`), and drafts and answers go back through it to the
store. Image attachments come through the plugin server too (`pin.attachment`); one that can't be drawn says so. A
press on a link opens what Paseo can open: the agent of a `message` or `transcript` link that names an agent of this
daemon, a `url`, an `issue` or `commit` given as an http(s) URL, and a `commit` as `owner/repo@sha` on GitHub.
Everything else, such as a file path or an issue ID, goes to the clipboard with a toast: the plugin SDK (0.18) has no
call that opens a file of the host. The pill icon carries a dot while the board has a new pin or an update the user
hasn't seen. The settings screen sits under Settings > Plugins.

## Tools and instructions

Every interactive agent gets the twelve tools in `agent.open.before`, except one whose launch already has an MCP
server named `pinboard`, the server of the core of earlier versions, which would give it a second set of tools and a
second board. They are attached with `defineAgentTool` and named
`pinboard_<name>` (`pinboard_pin_decision`, `pinboard_board_take`, ...). Providers spell attached tools their own way,
`mcp__paseo__pinboard_pin_decision` in Claude Code, so the descriptions and the instructions name the tools by the
`pinboard_` part, which is in all of them. A tool calls the library with the ID of the calling agent, so each pin
lands on the board of the session that pinned it, and answers with the JSON the MCP server of the core gave, as text
and as structured content; a mistake of the agent comes back as an error result. The input schemas of the library are
JSON Schema; `z.fromJSONSchema` of the Zod that Paseo provides turns them into the Zod schemas `defineAgentTool`
takes, and `tests/tools.test.ts` checks the round trip for every tool. Paseo checks the input against that schema
before the tool runs, so a value of the wrong type, a field the tool doesn't know, or a `null` for a field that is
left out is refused with the issues of the schema.

The same hook appends the instructions of the library to the system prompt (`appendSystemPrompt`), as they are.
Opens for history get neither.

## Boards

The plugin server opens the store of the library on the state directory once, at start, and keeps it for all agents.
It is the one process that writes there, which the Node storage of the library needs. The store reports each of its
changes with the board; the plugin then reads that board again for the list (the whole list only when a board was
created, deleted, renamed or got another owner; a burst gathered into one read) and for each open panel that shows
it, and passes both on to the pills, the panels, the label and name mirrors and delivery. A store that can't be opened
is tried again on the next use (an RPC, a subscription, a tool call), and the error shows in the panel and in
`paseo plugin logs`. When a changed State setting names a directory whose store can't be opened, everything stays on
the directory before, with a line in the log, until the setting changes again; answers a failed send could not put
back still go to the store they came from.

The server context of a plugin has no Paseo client, so delivery and the label and name mirrors start with the first
agent open, RPC or subscription. After a reload of the plugin that is the hook Paseo runs again for each open agent
before its next prompt or tool call, or an open panel.

The state directory is the setting State (a leading `~` is the home directory). With the setting empty it is `paseo`
in the state directory of pinboard: `$XDG_STATE_HOME/pinboard/paseo`, or `~/.local/state/pinboard/paseo` without that
variable; `~/Library/Application Support/pinboard/paseo` on macOS and `%LOCALAPPDATA%\pinboard\paseo` on Windows.
It holds `boards/` (one JSON file per board, image attachments in a folder per board), `answers/` (large answers saved
as files) and `owners/` (markers of the store). The layout is that of the core of earlier versions, so their boards
are read as they are. The Claude Code plugin has a state directory of its own, `claude-code/` beside this one.

One plugin process per state directory: enable only one of `pinboard` and `pinboard-dev`, and give the plugin in a
second daemon of the same user a State of its own. Two processes on one directory take no lock against each other and
can lose changes.

The pills and the panel go by the owners in the board list; the label is a mirror, written with
`paseo agent update <agent> --label pinboard.board=<board>` because the plugin SDK (0.18) can't write labels.
The CLI is the setting Paseo CLI, else the one of the Paseo app the daemon runs from (`$PASEO_CLI`, then
`packages/cli/bin/paseo` in the app tree), else `paseo` on the PATH. Failed writes back off from 5 seconds up to 5
minutes, with one log line per step. A label set by hand hands the board to that agent.

Queued answers go to the owner of the board without a Go button: when the owner is idle and the board has had no
answer change for 3 seconds, the plugin flushes the queue and sends it as one message. While the owner runs, the
answers wait on the board and can be taken back. A send that went through is confirmed to the store, which until then
keeps the board of an owner that claims another one. When the send fails, the answers go back in the queue, and the plugin
tries again after 30 seconds or when the status of the owner changes. When answers stay queued all the same, type
`go pinboard` in the chat: the agent then takes every queued answer itself.

## Updating from 0.3.0

Up to 0.3.0 the plugin started a Go core, which held the boards and gave agents its MCP server. Now:

- A core of 0.3.0 that still runs on the state directory is stopped once, at the first start. Its process decides:
  while the pid in `core.json` runs, the core is there. When its `GET /api/health` carries the ID of the file, the
  plugin asks it to exit (`POST /api/exit` with that ID) and waits up to 10 seconds for the pid to go; health
  answering with another ID means the pid and the URL belong to other programs. When the core doesn't answer or
  doesn't go, or `core.json` can't be read, the plugin leaves the boards closed and says why in the panel and in
  `paseo plugin logs`, naming the pid of the core where it can. Only then is there something to do by hand: end
  that process (its pid is in `core.json`), then open the panel again.
  `core.json`, `core.log` and `lock` stay in the directory, unused.
- The boards stay where they were and are read as they are.
- The settings Binary, Port, Core URL and Checkout are gone, and nothing is downloaded.
- The tools are named `pinboard_<name>` and come from Paseo instead of an MCP server `pinboard`; an agent open at the
  update gets them when Paseo reopens it before its next prompt.
- `PINBOARD_URL` is no longer in the environment of agents, and there is no HTTP API to call.

## Updating from 0.2.x

Up to 0.2.x the core of the plugin kept its state in the state directory of pinboard itself, with the boards of
Claude Code sessions among those of Paseo agents. The plugin now keeps it in `paseo/` there. The boards and answer files of
earlier versions stay where they were and are not moved, so an agent starts without its earlier board and the pins
on it.

To keep them, move each board to its host while nothing writes the boards: disable this plugin with
`paseo plugin disable pinboard`, close the Claude Code sessions, and stop a core of 0.2.x that still runs (it
listens on port 48790; Updating in [claude-code/README.md](../claude-code/README.md) has the commands).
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
where nothing reads it, and the loop names it; move it by hand the same way to the host it belongs to. On Windows
the folders are the same under `%LOCALAPPDATA%\pinboard`. Then enable the plugin again. Answers sent before the move
name the files by their old paths.

## Shared board rules

The rules of the board (sections, order, the actions of each kind, the answer built from a draft, the icon row and its
labels) live in `shared/board/` of the repo root (`types.ts`, `logic.ts`, `pin-ui.ts`).
Paseo compiles only files inside the plugin, and the packaged plugin ships only this folder, so the plugin uses a copy
in `shared/board/` here. After a change to one of those files at the repo root, run `npm run sync` here;
`tests/board-sync.test.ts` fails while the copy is behind. The board library in `server/board/` is copied the same way
by `node scripts/sync-board.mjs` at the repo root, which CI runs with `--check`.

## Dev plugin

The checkout installs as a second plugin, `pinboard-dev`, beside the packaged `pinboard`, and only one of the two is
enabled at a time. It uses the same state directory as the packaged plugin, so boards, pins and queues carry over.

Once:

```sh
paseo plugin install <checkout>/paseo --id pinboard-dev
```

Switch to the dev plugin, and back:

```sh
paseo plugin disable pinboard && paseo plugin enable pinboard-dev
paseo plugin disable pinboard-dev && paseo plugin enable pinboard
```

After a change to the plugin, or to `board/` followed by `node scripts/sync-board.mjs`:
`paseo plugin reload pinboard-dev`.

```sh
nix develop
npm ci
npm run typecheck
npm test            # against a real store in temporary directories, with a stand-in for Paseo
npm run build       # bundles both entries to dist/ as a check of the import rules; Paseo compiles the source itself
```

Packaging: ship `paseo-plugin.json`, `OVERVIEW.md`, `index.client.tsx`, `index.server.ts`, `client/`, `server/` and
`shared/` (the `files` of `package.json`); all imports are the host's, so no `node_modules`.
`server/default-paseo.ts` may name a paseo CLI to use when the Paseo app gives none.

## Nix install

Take the plugin from the flake. With the NixOS module of Paseo (`nixosModules.paseo` of `github:getpaseo/paseo`):

```nix
# flake inputs
pinboard.url = "github:andsens/pinboard";
# NixOS configuration
services.paseo.settings = {
  pluginsEnabled = true;
  plugins.pinboard = {
    source = "directory";
    path = "${inputs.pinboard.packages.${pkgs.stdenv.hostPlatform.system}.paseo-plugin}";
  };
};
```

`services.paseo.settings` replaces `config.json` of the daemon on every start, so the rest of the Paseo settings
go there too. The flake builds its packages for `x86_64-linux` and `aarch64-linux` only, and the flake input reads
the default branch `stable`, so it takes the newest release.

## Release install

A Paseo without Nix installs the plugin from GitHub:

```sh
paseo plugin install github:andsens/pinboard:paseo
```

Paseo clones the repository, checks out the default branch `stable` and registers `paseo/` of that checkout as the
plugin folder. It compiles the TypeScript itself and runs no `npm install`, as the manifest has no `build` commands.
`paseo plugin update` moves to the head of `stable`, which each release moves to a commit on top of its tag
(docs/development.md, Releasing).
