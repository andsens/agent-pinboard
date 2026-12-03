# Claude Code bridge

The Claude Code side of Pinboard, as a Claude Code plugin made of one hooks module: the counterpart of the Paseo
bridge (`docs/contracts.md`, section 7) for sessions in Claude Code, the desktop app's Code tab included.

The plugin is Pinboard, `pinboard` as its ID (its tools `mcp__pinboard__…`, its skill `pinboard:pinboard`).

| Path | What |
|---|---|
| `.claude-plugin/plugin.json` | The manifest, with the settings: binary, port |
| `hooks/register.tsx` | The bridge: core, tools, delivery, the band and the pane |
| `hooks/core.ts` | Finds the core, and downloads the core of a release into the cache |
| `types/index.d.ts` | The plugin state the band and the pane read: the board of the session, what the pane unfolded |
| `tests/pane.test.tsx` | The pane against a mocked core: `claude plugin test claude-code` |
| `tests/bridge.test.ts` | Delivery, the session ID and the system-prompt section against a mocked engine, in the same run |
| `tests/core.test.ts` | Finding and downloading the core against a mocked engine, in the same run |
| `tests/flow.test.ts` | How the plugin comes by its core (`core.json`, the probe, a start, the setting Port, a replace, standing down inside Paseo), in the same run |
| `skills/pinboard/SKILL.md` | The server instructions as a skill, verbatim (`internal/server/server_test.go` checks), for sessions without the system-prompt section |

What it does:

- **Core**: the plugin has a core of its own, apart from the core of the Paseo plugin, in the state directory
  `claude-code` inside that of pinboard (State, below). At session start it reads `core.json` there and asks the core
  that file names for `GET /api/health`, with 2 seconds to answer. A core that answers with the ID of that file is used.
  When none does, the plugin starts `pinboard serve --listen 127.0.0.1:<port> --state <dir> --detach`, on port 48791
  unless the setting Port names another; `0` is a free port, where the core takes the port of the last core first,
  and a value that is no port from 0 to 65535 gets a toast and 48791. A core that runs keeps its port: a changed
  setting applies the next time a core starts. When another program holds the port, the core doesn't start and a
  toast says so, naming the port and the setting. The core detaches itself (a session of its own; on Windows, no
  console), so it outlives the session and the other Claude Code sessions use it too, with its output in `core.log`
  in its state directory. A core strictly older than the one the plugin would start is asked to exit
  (`POST /api/exit`, with the version and the ID it answered) and replaced, at most every 30 seconds, once the core
  to start in its place is there: while its download fails, the older core is used. A core of the same or a newer
  version, or of a version that can't be compared, is used as it is. The versions compare as semver: that of the running core from its health
  answer, the wanted one the release of the plugin, or what `<binary> --version` prints with Binary set or in a
  checkout. `PINBOARD_URL` in the environment of the session names the core in use to scripts
  (`docs/contracts.md`, section 6). The binary is
  the setting Binary when set (the Nix package sets it to its own core). Else, in a copy from a release, which has
  the version in `.claude-plugin/plugin.json`, the core of that release (`v<version>`): on first start the plugin
  fetches `SHA256SUMS` and `pinboard-<os>-<arch>.tar.gz` from the GitHub release, checks the sum, unpacks the
  archive with `tar` and moves the core, made executable, to
  `$XDG_CACHE_HOME/pinboard/cores/<tag>/<os>-<arch>/bin/pinboard[.exe]` (`~/.cache` without it, `~/Library/Caches`
  on macOS, `%LOCALAPPDATA%` on Windows), the cache the Paseo plugin uses too; later starts take it from there. A
  failed download says why in a toast, with the setting Binary as the way out, and the next start tries again. Else,
  in a checkout, which has no version, `pinboard` on the PATH; a checkout never downloads. A core that stops answering for 5 seconds is looked for again through `core.json`, and started again when none answers, at most every 30 seconds. A start that fails for the same reason as the one before says so in no second toast.
- **Inside Paseo**: in a session that Paseo runs, the plugin stands down: no core, no tools, no delivery, no
  `/pinboard-pane` and no system-prompt section. It takes that from `PASEO_AGENT_ID` in the environment at session
  start, whatever `PINBOARD_URL` says. Such a session gets its board from the Paseo plugin, and has no board when the
  Paseo plugin is not installed or has no core, or when the agent is not interactive. A board the band or the pane
  still held from a session outside Paseo is dropped.
- **Tools**: in place of an MCP server entry, the plugin reads `initialize` and `tools/list` from
  `<core>/mcp?agent=<session ID>` and registers each tool as `mcp__pinboard__<tool>`, answering the calls by
  forwarding them to the core with the same address, with only the properties of the input schema of the tool (the
  call event carries fields of the engine too). So every session gets the board of its own session ID, which a static
  MCP URL in the settings can't give. The session ID is read at every call and every poll: after `/clear` or a
  resume the process goes on under another one, and the tools, the pane and the delivery follow it. The board of the
  session before stays with that session ID. The server instructions from `initialize` go into the system prompt as the section
  `pinboard:instructions` (a `prompt.compose` hook), absent until the core answered; a session keeps the system prompt
  of its first request, so a core that answers later reaches the next session or the prompt after a compaction. On a
  machine with managed settings, and in a Team or Enterprise organization, the built-in plugin `sec-default` keeps
  every plugin a person installs or loads by path out of the system prompt: then the section is missing, the session
  shows a notice that the `prompt.compose` hook was skipped, and the model loads the same text as the skill
  `pinboard:pinboard` before pinning or asking the user anything. The section comes back when the managed settings
  enable the plugin themselves: see With managed settings under Installing. A Go test keeps the skill in step with the instructions of the core. The tools are answered at `tool.call`, which skips the permission check: `tool.run`
  reaches a tool only by its exact name, and the names come from the core at run time.
- **Delivery** (implicit Go): every second it reads `GET /api/boards` and finds the board the session owns. When the
  session runs no turn and the board has had no answer change for 3 seconds, it flushes the queue and submits the text
  as a prompt, which starts a turn of its own. When the submit fails or the prompt is refused (a hook, a limit of
  the host) it unflushes and tries again after 30 seconds. A flush or an unflush that fails is tried again
  after 30 seconds too, and nothing is flushed while an unflush is open; an unflush the core refuses (a 4xx) is given up, with its answers. When answers stay queued all the same, type `go pinboard`
  in the chat: the agent then takes every queued answer itself.
- **Band**: above the prompt, while the session owns a board: "Pinboard", a dot while something on the board is unseen,
  the number of queued answers, and Open on the right, which opens the pane.
- **Pane**: the board, drawn with the elements of the plugin API beside the chat (the desktop app, the terminal in
  fullscreen) or above the prompt, opened from the band or with `/pinboard-pane`; there is no browser view. Critical
  pins come first, then the other pins in board order, then status pins newest update first with Clear all. Each pin is
  a card with a border in the colour of its kind: its summary with the badge and markers and its actions as glyphs on
  the right (✓ send, done or approve, ↩ on a task the reply alone, ↻ rephrase, ✕ dismiss or reject, ↶ take a queued
  answer back), options as buttons (ticks with `multiple`, sent with ✓), a text field whose Enter sends the action of the
  kind (none beside the paste box of a task, its command above it), links (one with an address opens, any other target
  is copied on a press), folded details (markdown), attachments (diffs and text as code) and earlier wording. Typing is saved as the draft on the next
  poll tick without drawing the pane again. The board is read again whenever its `updatedAt` in the board list moves,
  and after every write. As a minimized widget in the desktop app it shows the name and the counts. An image attachment,
  which no element draws, shows its name and size. A queued pin keeps its fields with what was sent, so the card keeps
  its height; the elements have no read-only field, so typing there goes nowhere. A pin that leaves the board stays
  where it was, dim and inert, until the user has done nothing in the pane (a press, typing, a move of the focus ring,
  a scroll) for 2 seconds; the pane hears no pointer movement. A new or reworded pin is reported seen when the user
  touches it (a press, typing, the focus ring) or answers it: the pane can't tell which cards are in view.

- **Board name**: as section 7 has the Paseo bridge do, the board is named after the session: every 10 seconds the
  plugin reads the session title and, when it differs from the board name, puts it with `PUT /api/boards/{board}/name`,
  made one line and cut to 60 characters with an ellipsis. The plugin API has no session title, so it comes from the
  desktop app's `ccd_session_mgmt` server (`get_session` for `self`); outside the app, and while the session has no
  title, the board keeps its name. Failed writes wait 5 seconds, doubling up to 5 minutes.

## Installing

There are three ways in. A marketplace install takes the newest release (in `/plugin` its version is the release),
and so does the Nix package from the flake input `github:andsens/pinboard`, which reads the default branch `stable`.
A checkout takes the code of main, which runs ahead of the release.

### From the marketplace (the newest release)

The repository is a plugin marketplace (`.claude-plugin/marketplace.json`). At the prompt of a terminal session:

```
/plugin install pinboard --marketplace andsens/pinboard
```

Answer `y` to add the marketplace, then pick a scope: user for every session, the desktop app's Code tab included.
Or, from a shell, which adds the marketplace and installs at the user scope in one go:

```sh
claude plugin install pinboard --marketplace andsens/pinboard
```

In the desktop app, where `/plugin` doesn't run: + next to the prompt box, then Plugins, Add marketplace with
`andsens/pinboard`, then Add plugin. A plugin installed from a terminal at the user scope loads in the Code tab's
sessions too.

On first start the plugin downloads the core of its release for Linux, macOS or Windows, each on x86 and arm, from
the GitHub release (Core, above), so nothing else needs installing. Without network access to GitHub, or on another
platform, set Binary to a `pinboard` binary with `/plugin configure pinboard@pinboard`. The binaries are not signed:
macOS may quarantine the core and Windows SmartScreen may warn about it. The settings (Binary and Port) keep their
defaults until `/plugin configure pinboard@pinboard`.

Third-party marketplaces don't update by themselves: turn on auto-update for `pinboard` in `/plugin` > Marketplaces,
or update with `claude plugin update pinboard@pinboard`, then `/reload-plugins`.

### With Nix

`packages.<system>.claude-plugin` is the plugin as a directory, with Binary defaulting to the core of the same
flake. Load it through `CLAUDE_CODE_PLUGIN_DIRS`, in the environment of Claude Code or the `env` block of
`~/.claude/settings.json`, as in `CLAUDE_CODE_PLUGIN_DIRS = "${inputs.pinboard.packages.${system}.claude-plugin}"`.

### From a checkout

For main as it is, or to work on the plugin. Clone the repository and name its `claude-code/` folder in
`CLAUDE_CODE_PLUGIN_DIRS`, as above (or start one session with `claude --plugin-dir <checkout>/claude-code`):

```sh
git clone https://github.com/andsens/pinboard
```

A checkout downloads no core: the plugin starts `pinboard` from the PATH, or the one the setting Binary names, which
has to be a core of 0.3.0 or later: one of 0.2.x, which knows no `--version` and writes no `core.json`, is
not started, and a toast says so once. Build it
with `nix build .#pinboard` in the checkout, or with `go build` (`CGO_ENABLED=0` on NixOS). A session in a terminal
reloads the module after every save; the desktop app's sessions do so with `CLAUDE_CODE_PLUGIN_DIR_WATCH=1` set the same
way as `CLAUDE_CODE_PLUGIN_DIRS`.

### With managed settings

Where managed settings exist (`managed-settings.json` or a file in `managed-settings.d` of the Claude Code
directory of the system), a plugin installed by a person works, but its rules stay out of the system prompt and
reach the model only as the skill. To get the section, the managed settings name a marketplace with the plugin,
enable the plugin and list it in `appendPlugins`:

```json
{
  "extraKnownMarketplaces": {
    "pinboard": { "source": { "source": "directory", "path": "/path/to/marketplace" } }
  },
  "enabledPlugins": { "pinboard@pinboard": true },
  "appendPlugins": ["pinboard@pinboard"]
}
```

The folder at `path` holds `.claude-plugin/marketplace.json` with a plugin `pinboard` whose `source` is the
plugin folder beside it (`"./pinboard"`, a copy of `claude-code/`). Leave the plugin out of
`CLAUDE_CODE_PLUGIN_DIRS` then, or it loads twice. `prependPlugins` stays unset: setting it takes `sec-default`
out of its seat. Seen to work with Claude Code 2.1.330.

## Stopping and uninstalling

The core keeps running after the last session ends. Stop it with `pinboard stop --state <state directory>`, with
the state directory below: the core answers the requests it has and exits. A marketplace install has no `pinboard`
on the PATH; its binary is in the cache, `pinboard/cores/<tag>/<os>-<arch>/bin/pinboard[.exe]` in the cache directory
named under Core above. Without a binary, end the process whose `pid` is in `core.json` of the state directory.
Nothing is lost: boards and queued answers are on disk, and the next core reads them. While a
session with the plugin is open, the plugin starts the core again within 30 seconds, so close those sessions or
uninstall first.

### Updating from 0.2.x

Up to 0.2.x both plugins shared one core on port 48790, with the boards of both in the state directory of pinboard.
The core of this plugin now listens on 48791.
The boards of Claude Code sessions stay there, among those of Paseo agents, and are not moved, so a session starts
without its earlier board and the pins on it. To keep the old boards, move those of Claude Code sessions into
`claude-code/` there while no core runs: Updating from 0.2.x in [paseo/README.md](../paseo/README.md) says how to
tell the boards of the two apart, with the commands that move each to its place.

A core of 0.2.x that still runs is not replaced, and has no stop command. While it runs it also holds the port of
the Paseo plugin. The plugin says so once in a toast, when it starts its first core and finds the old one on port
48790 (its health is a bare `204` and it lists boards). That core may belong to a Paseo or a Claude Code session with
an older pinboard plugin, which starts it again: update the plugin there or close the session first. The toast then
gives the command that ends the program listening on port 48790 and no other core: `fuser -k -TERM 48790/tcp` on
Linux, `lsof -ti tcp:48790 -s tcp:LISTEN | xargs kill` on macOS, and in PowerShell on Windows
`Stop-Process -Id (Get-NetTCPConnection -LocalPort 48790 -State Listen).OwningProcess`.

### Uninstalling

To uninstall, run `claude plugin uninstall pinboard@pinboard`, then `claude plugin marketplace remove pinboard` to
drop the marketplace, and stop the core. These files stay until deleted by hand:

- **State**: `$XDG_STATE_HOME/pinboard/claude-code`, or `~/.local/state/pinboard/claude-code` without that variable;
  `~/Library/Application Support/pinboard/claude-code` on macOS and `%LOCALAPPDATA%\pinboard\claude-code` on Windows. It holds `boards/` (one JSON file per board, image attachments
  in a folder per board), `answers/` (large answers saved as files), `core.json` (the address, process ID, version
  and ID of the core), `lock` and `core.log`, the output of the core, which only grows. The core of the Paseo plugin
  keeps its state beside it, in `paseo/` of the folder above.
- **Cached cores**: `pinboard/cores/` in the cache directory named under Core above, one folder per release. The
  Paseo plugin uses the same cache.

## Developing

Load the folder into a session with `claude --plugin-dir claude-code`, or name it in `CLAUDE_CODE_PLUGIN_DIRS`;
either reloads the module after each change. Check it with:

```sh
claude plugin validate claude-code
```

The core comes from `go build` in the repo root (`CGO_ENABLED=0` on NixOS, whose loader isn't at the path a cgo build
names) or from `nix build .#pinboard`; point the setting Binary at it when it isn't on the PATH.
