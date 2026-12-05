# Claude Code bridge

The Claude Code side of Pinboard, as a Claude Code plugin made of one hooks module: the counterpart of the Paseo
bridge (`docs/contracts.md`, section 7) for sessions in Claude Code, the desktop app's Code tab included. The plugin
keeps the boards itself with the board library of `board/` and gives every session the pinboard tools. It starts no
other process and uses no network.

The plugin is Pinboard, `pinboard` as its ID (its tools `mcp__pinboard__…`, its skill `pinboard:pinboard`).

| Path | What |
|---|---|
| `.claude-plugin/` | The manifest, with no settings, and the icon |
| `hooks/register.tsx` | The bridge: the storage of the library over the file calls of the engine (`$.fs`), the state directory, the check of the configuration directory, tools, delivery, the band and the pane |
| `hooks/board/src/` | The board library: a copy of `board/src` made by `node scripts/sync-board.mjs`. Generated; edit `board/` |
| `types/index.d.ts` | The plugin state the band and the pane read: the board of the session, what the pane unfolded |
| `skills/pinboard/SKILL.md` | The instructions of the library as a skill, for when the note of the rules is gone |
| `tests/world.ts` | The engine for the tests: files in memory, with writes on a condition. `tests/` is in a checkout only: a release leaves it out |
| `tests/store.test.ts`, `tests/open.test.ts`, `tests/storage.test.ts` | The start and the first pin; opening the boards and what other sessions do to them (old engine, configuration directory); framed files and torn reads |
| `tests/faults.test.ts` | The engine misbehaving: midway reads, failing writes, torn files |
| `tests/bridge.test.ts`, `tests/pane.test.tsx` | Delivery and tools; the pane. `claude plugin test claude-code` runs all of them |

## What it does

- **Boards**: every session runs its own copy of the module, on one state directory, and no process is shared. The
  library changes a board with a conditional write (`$.fs.write` with `ifVersion`); a write that lost starts over from
  the read. What the library guarantees is in [board/README.md](../board/README.md). Conditional writes need Claude
  Code 2.1.334 or newer. On an older engine, which a `$.fs.stat` without a `version` gives away, the plugin does not
  open the boards and says so in a toast once. The session then gets no tools and no instructions, since every call
  would be refused.
- **Frame**: a write of the engine is in place, so a reader may see a file half done. A board file is therefore kept in
  a frame, a header line with the length and a checksum, and a read is repeated (up to seven tries over about 0.3
  seconds) until the text proves whole. A write that fails partway is made again at the version it left the file
  with, up to three times. A file that still does not prove whole fails the read with its path while it is younger
  than a minute, or dated in the future, since a writer may still be at it. An older one was left by a write that
  was cut off: the module moves it to `torn/<directory>-<name>-<time>` in the state directory, reads it as missing,
  and says so once in a toast and on the top line of the pane, with the new path. Nothing deletes what is in
  `torn/`; the pins of such a board are in that file as far as the write got. A session frozen for over a minute in
  the middle of a write (a suspended machine, a debugger) loses the board it was writing this way. `config-dir` is
  never set aside: torn, it stays an error with its path, to repair or remove by hand once no session runs.
- **Configuration directory**: conditional writes hold only between sessions of one Claude Code configuration
  directory (`CLAUDE_CONFIG_DIR`, or `.claude` in the home directory). The first session writes its directory into
  `config-dir` in the state directory. A session under another one does not open the boards, and says which directory
  holds them. It gets no tools and no instructions either.
- **Tools**: the twelve tool definitions of the library are registered at session start as `mcp__pinboard__<name>`
  and answered at `tool.call` by the tool functions of the library, with the session ID as the agent. The session ID
  is read at every call and every poll: after `/clear` or a resume the process goes on under another one, and the
  tools, the pane and the delivery follow it. The board of the session before stays with that session ID. A refusal of
  the library comes back as the denial text (JSON with `error`). `tool.call` skips the permission check. A first pin
  or a claim can wait up to about 7 seconds on a busy board (see the library), and a board that stays busy is refused
  with the words of the library.
- **Rules**: the text `instructions('mcp__pinboard__')` of the library, with the tool names under their prefix, goes
  to the model once per session as a note (`$.session.append`, a `user` row named `pinboard.rules` that the model
  reads before its next request and the person does not see as typed), again after a `/clear`, and not twice after a
  reload. Nothing goes in the system prompt: wherever the built-in plugin `sec-default` is seated (on a machine with
  managed settings, and in a Team or Enterprise organization) it sends every prompt hook of a plugin a person
  installs on past it, with a notice for each, while the note of such a plugin goes through. A compaction may
  summarise the note away; the skill `pinboard:pinboard` carries the same text.
- **Poll**: once a second the module reads the board of the session, one file. That is how a claim or a transfer by
  another session shows. A session without a board looks for one every 5 seconds, which can mean reading every board.
- **Delivery** (implicit Go): when the session runs no turn and the board has had no answer change for 3 seconds, the
  module flushes the queue and submits the text as a prompt, which starts a turn of its own, and confirms it with
  `delivered`. When the submit fails or the prompt is refused (a hook, a limit of the host) it puts the answers back
  with `unflush` and tries again after 30 seconds. Only the session that owns a board delivers it. When answers stay
  queued all the same, type `go pinboard` in the chat: the agent then takes every queued answer itself.
- **Inside Paseo**: in a session that Paseo runs, the plugin stands down: no boards, no tools, no delivery and no
  `/pinboard-pane`. It takes that from `PASEO_AGENT_ID` in the environment at session start. Such a session gets its
  board from the Paseo plugin, and has none when that plugin is not installed or the agent is not interactive. A
  board the band or the pane still held from a session outside Paseo is dropped.
- **Band**: above the prompt, while the session owns a board: "Pinboard", a dot while something on the board is unseen,
  the number of queued answers, and Open on the right, which opens the pane.
- **Pane**: the board, drawn with the elements of the plugin API beside the chat (the desktop app, the terminal in
  fullscreen) or above the prompt, opened from the band or with `/pinboard-pane`; there is no browser view. Critical
  pins come first, then the other pins in board order, then status pins newest first with Clear all. Each pin is a card
  with a border in the colour of its kind, its actions as glyphs (✓ send, done or approve, ↩ reply alone on a task, ↻
  rephrase, ✕ dismiss or reject, ↶ take a queued answer back), options, a text field whose Enter sends the action of
  the kind, links, folded details, attachments and earlier wording. Typing is saved as the draft on the next poll tick.
  A pin that leaves the board stays, dim and inert, until the user has done nothing in the pane for 2 seconds. A new or
  reworded pin is reported seen when the user touches or answers it: the pane can't tell which cards are in view.
- **Board name**: the board is named after the session, as section 7 has the Paseo bridge do: every 10 seconds the
  module reads the session title (from the `ccd_session_mgmt` server of the desktop app; outside the app the board
  keeps its name) and sets it when it differs, made one line and cut to 60 characters. Failed writes wait 5 seconds,
  doubling up to 5 minutes.

## What the module reads, writes and sends

The hooks module runs inside Claude Code, so here is all it does outside its own drawing:

- **Network**: none. The module makes no request and the manifest declares no host.
- **Files**: it reads and writes only its state directory (State, below): board files, answer files, images copied
  from a path an agent attached, owner markers, `config-dir`, and `torn/` for files a cut-off write left. It writes
  no build, start-up, settings or instructions file. The one file it reads elsewhere is its own manifest, to learn
  whether the engine has conditional writes. An image attachment is copied from the path the agent gave. Every file
  call is one of Claude Code itself (`$.fs`, with `rename`, `copy` and writes on a condition from 2.1.334 on), none
  of another plugin.
- **Environment**: it reads `XDG_STATE_HOME`, `HOME`, `LOCALAPPDATA` and `USERPROFILE` to find the state directory,
  `CLAUDE_CONFIG_DIR` for the configuration directory the boards belong to, and `PASEO_AGENT_ID` to stand down in a
  session Paseo runs. None of them leaves the module.
- **Prompts it submits**: when the session is idle and the user queued answers on the board, the module submits one
  prompt with those answers: the summary of each pin and what the user chose or typed. An answer over 2,000
  characters is named by the path of its answer file. Nothing else is put in a prompt.
- **A note at the start**: the module appends the rules for the tools to the session once, as a note to the model.
- **The tool it calls itself**: `get_session` of the `ccd_session_mgmt` server of the desktop app, every 10 seconds,
  for the title of the session, which becomes the name of the board. It calls no other tool.
- **Tools and commands it adds**: the twelve tools `mcp__pinboard__…`, which only change the board of the session,
  and the command `/pinboard-pane`. Its hook on `command.run` answers that command alone, by opening the pane. Its
  hook on `tool.call` answers calls of its own tools from the board and passes every other call on unchanged.
- **Timer**: the board library takes the timer of its host by name when the host gives it no sleep function. The
  module gives it one.

## State

The state directory is `claude-code` inside the state directory of pinboard: `$XDG_STATE_HOME/pinboard/claude-code`,
or `~/.local/state/pinboard/claude-code` without that variable; `~/Library/Application Support/pinboard/claude-code`
on macOS and `%LOCALAPPDATA%\pinboard\claude-code` on Windows. The layout is that of the library (`boards/`,
`answers/`, `owners/`, see [board/README.md](../board/README.md)), with `config-dir` beside them. The Paseo plugin
keeps its state next to it, in `paseo/`.

Boards from 0.3.0 carry over. A board file from before is read as it is and rewritten in the frame of the library with
its first change. `core.json`, `core.log` and `lock` of the old core stay and are ignored. There is no way back to the
Go core for a directory this version wrote.

## Installing

There are three ways in. A marketplace install takes the newest release (in `/plugin` its version is the release),
and so does the Nix package from the flake input `github:andsens/pinboard`, which reads the default branch `stable`.
A checkout takes the code of main, which runs ahead of the release. Whichever way, it needs Claude Code 2.1.334 or
newer, and nothing else: no binary and no download.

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

Third-party marketplaces don't update by themselves: turn on auto-update for `pinboard` in `/plugin` > Marketplaces,
or update with `claude plugin update pinboard@pinboard`, then `/reload-plugins`.

### With Nix

`packages.<system>.claude-plugin` is the plugin as a directory. Load it through `CLAUDE_CODE_PLUGIN_DIRS`, in the
environment of Claude Code or the `env` block of `~/.claude/settings.json`, as in
`CLAUDE_CODE_PLUGIN_DIRS = "${inputs.pinboard.packages.${system}.claude-plugin}"`.

### From a checkout

For main as it is, or to work on the plugin. Clone the repository and name its `claude-code/` folder in
`CLAUDE_CODE_PLUGIN_DIRS`, as above (or start one session with `claude --plugin-dir <checkout>/claude-code`):

```sh
git clone https://github.com/andsens/pinboard
```

A session in a terminal reloads the module after every save; the desktop app's sessions do so with
`CLAUDE_CODE_PLUGIN_DIR_WATCH=1` set the same way as `CLAUDE_CODE_PLUGIN_DIRS`.

## Updating

From 0.3.0, close the sessions that started under that version and quit its core if it still runs (from its tray
icon, or end the process) before a session of this version opens the boards, since that core writes boards back from
memory with no condition.

 The settings Binary and Port are gone, nothing is downloaded, and `PINBOARD_URL` is no longer set.

A core of 0.2.x on port 48790 is not stopped by this version. A session with an older pinboard plugin starts it
again: update the plugin there or close the session first, then end the program on port 48790: `fuser -k -TERM 48790/tcp` on Linux,
`lsof -ti tcp:48790 -s tcp:LISTEN | xargs kill` on macOS, and in PowerShell on Windows
`Stop-Process -Id (Get-NetTCPConnection -LocalPort 48790 -State Listen).OwningProcess`. The boards of Claude Code
sessions from 0.2.x lie among those of Paseo agents; Updating from 0.2.x in [paseo/README.md](../paseo/README.md)
says how to move them into `claude-code/`.

## Uninstalling

Run `claude plugin uninstall pinboard@pinboard`, then `claude plugin marketplace remove pinboard`. The state directory
stays until deleted by hand (State, above).

## Developing

Load the folder into a session with `claude --plugin-dir claude-code`, or name it in `CLAUDE_CODE_PLUGIN_DIRS`;
either reloads the module after each change. Check it with:

```sh
claude plugin validate claude-code
claude plugin test claude-code
```

The tests run against files in memory and contact nothing; `tests/world.ts` can make those files misbehave as the
engine does (a write seen midway, a write that fails partway, a rename that finds nothing). What they can't show is
several processes on one directory. `scripts/claude-code/multi-session.sh` at the repo root does: it starts real
sessions of `$CLAUDE` (2.1.334 or newer) with a renamed copy of the plugin and the plugin in `driver/` beside it, whose `/drive` command calls the tools with no
model call, against a temporary state directory, and checks that every acknowledged pin is on a board in a whole
file, what became of the claims, and that torn files were set aside once. After a change in `board/`, run
`node scripts/sync-board.mjs` at the repo root to update `hooks/board/src/`; CI runs it with `--check`.

A plugin installed through managed settings shuts out a `--plugin-dir` copy of the same name ("locked by managed
settings"), so a development copy runs only where the managed one is absent.
