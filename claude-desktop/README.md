# Claude Code bridge

The Claude Code side of Pinboard, as a Claude Code plugin made of one hooks module: the counterpart of the Paseo
bridge (`docs/contracts.md`, section 9) for sessions in Claude Code, the desktop app's Code tab included.

The plugin is Pinboard, `pinboard` as its ID (its tools `mcp__pinboard__…`, its skill `pinboard:pinboard`).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../docs/images/claude-desktop-dark.png">
  <img src="../docs/images/claude-desktop-light.png" alt="A Claude Code session in the desktop app: the chat on the left with the Pinboard band above the prompt, the board of the session in the browser pane on the right" width="900">
</picture>

| Path | What |
|---|---|
| `.claude-plugin/plugin.json` | The manifest, with the settings: binary, port, view directory |
| `hooks/register.tsx` | The bridge: core, tools, delivery, the band |
| `types/index.d.ts` | The plugin state the band and the pane read: the board of the session, what the pane unfolded |
| `tests/pane.test.tsx` | The pane against a mocked core: `claude plugin test claude-desktop` |
| `skills/pinboard/SKILL.md` | The server instructions as a skill, verbatim (`internal/server/server_test.go` checks) |

What it does:

- **Core**: at session start, when nothing answers on `127.0.0.1:48790` (setting Port), it starts
  `pinboard serve --listen 127.0.0.1:<port> --detach`, with a further `--listen` for each of the setting Extra
  addresses and `--public-url` for the setting Public URL, which the Browser and Open in browser buttons use too.
  The core detaches itself (a session of its own; on Windows, no console), so it outlives the session and other sessions share it, with its output in `core.log` in its
  state directory. The binary is the setting Binary when set (the Nix package sets it to its own core); else the one a
  release bundles in this folder for the platform, `cores/<os>-<arch>/pinboard[.exe]` with the view in `web/`
  (`$CLAUDE_PLUGIN_ROOT`, from `$.process.hookEnv()`); else `pinboard` on the PATH. The setting View directory
  adds `--web`. A core that stops answering for 5 seconds is started again, at most every 30 seconds.
- **Tools**: in place of an MCP server entry, the plugin reads `initialize` and `tools/list` from
  `<core>/mcp?agent=<session ID>` and registers each tool as `mcp__pinboard__<tool>`, answering the calls by
  forwarding them to the core with the same address, with only the properties of the input schema of the tool (the
  call event carries fields of the engine too). So every session gets the board of its own session ID, which a static
  MCP URL in the settings can't give. The server instructions reach the model as the skill `pinboard:pinboard`,
  which it loads before pinning or asking the user anything, not as a system-prompt section: an organization guard
  plugin (`cc-plugin-sec-default`) keeps plugins out of the system prompt. A Go test keeps the skill in step with the
  instructions of the core. The tools are answered at `tool.call`, which skips the permission check: `tool.run`
  reaches a tool only by its exact name, and the names come from the core at run time.
- **Delivery** (implicit Go): every second it reads `GET /api/boards` and finds the board the session owns. When the
  session runs no turn and the board has had no answer change for 3 seconds, it flushes the queue and submits the text
  as a prompt, which starts a turn of its own. When the submit fails it unflushes and tries again after 30 seconds.
- **Band**: above the prompt, while the session owns a board: "Pinboard", a dot while something on the board is
  unseen, the number of queued answers, Open, which opens the pane, and Browser, which loads the web view in the
  desktop app's browser pane through the `Claude_Browser` MCP server and brings the pane into view through the app's
  `ccd_view` server (the app shows the pane by itself only for the model's own call). A plugin can't draw an
  `http://` link on the desktop surface or embed the view, hence the browser pane. Where loading fails, Browser says
  why in a toast and copies the URL.
- **Pane**: the board drawn with the elements of the plugin API, beside the chat (the desktop app, the terminal in
  fullscreen) or above the prompt, opened from the band or with `/pinboard-pane`. The same regions as the view: critical
  pins, then the other pins in board order, then status pins newest update first with Clear all. Each pin has its
  summary with the badge and markers, options as buttons (ticks with `multiple`, sent with Send), a text field,
  the paste box and command of a task, folded details (markdown), attachments (diffs and text as code) and earlier
  wording, and the actions of the kind; a queued pin shows its action and Take back. Typing is saved as the draft on
  the next poll tick. The board is read again whenever its `updatedAt` in the board list moves, and after every
  write. As a minimized widget in the desktop app it shows the name and the counts. What the elements can't draw
  goes to the browser pane: image attachments (desktop has no image element) and free-form pins (no DOM for the
  sandboxed frame), each with an Open in browser button. Not like the view: pins are reported seen when the user
  acts in the pane rather than when they scroll into view, and a pin that leaves the board goes at once instead of
  fading for 2 seconds.

- **Board name**: as section 9 has the Paseo bridge do, the board is named after the session: every 10 seconds the
  plugin reads the session title and, when it differs from the board name, puts it with `PUT /api/boards/{board}/name`,
  made one line and cut to 60 characters with an ellipsis. The plugin API has no session title, so it comes from the
  desktop app's `ccd_session_mgmt` server (`get_session` for `self`); outside the app, and while the session has no
  title, the board keeps its name. Failed writes wait 5 seconds, doubling up to 5 minutes.

## Installing

There are three ways in. A marketplace install takes the newest release; the Nix package and a checkout take the
code of main, which runs ahead of the release (in `/plugin` the installed version is the commit the marketplace
pins, its first 12 characters).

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

A release brings the core for Linux, macOS and Windows, each on x86 and arm, so nothing else needs installing. The
binaries are not signed: macOS may quarantine the core and Windows SmartScreen may warn about it. The settings
(Binary, Port, View directory and the rest) keep their defaults until `/plugin configure pinboard@pinboard`.

Third-party marketplaces don't update by themselves: turn on auto-update for `pinboard` in `/plugin` > Marketplaces,
or update with `claude plugin update pinboard@pinboard`, then `/reload-plugins`.

### With Nix

`packages.<system>.claude-plugin` is the plugin as a directory, with Binary defaulting to the core of the same
flake. Load it through `CLAUDE_CODE_PLUGIN_DIRS`, in the environment of Claude Code or the `env` block of
`~/.claude/settings.json`, as in `CLAUDE_CODE_PLUGIN_DIRS = "${inputs.pinboard.packages.${system}.claude-plugin}"`.

### From a checkout

For main as it is, or to work on the plugin. Clone the repository and name its `claude-desktop/` folder in
`CLAUDE_CODE_PLUGIN_DIRS`, as above (or start one session with `claude --plugin-dir <checkout>/claude-desktop`):

```sh
git clone https://github.com/andsens/pinboard
```

A checkout bundles no core: the plugin starts `pinboard` from the PATH, or the one the setting Binary names. Build it
with `nix build .#pinboard` in the checkout, which puts the view beside it, or with `go build` and the view from `npm
--prefix web ci && npm --prefix web run build`, with the setting View directory set to `<checkout>/web/dist`. A session
in a terminal reloads the module after every save; the desktop app's sessions do so with
`CLAUDE_CODE_PLUGIN_DIR_WATCH=1` set the same way as `CLAUDE_CODE_PLUGIN_DIRS`.

## Developing

Load the folder into a session with `claude --plugin-dir claude-desktop`, or name it in `CLAUDE_CODE_PLUGIN_DIRS`;
either reloads the module after each change. Check it with:

```sh
claude plugin validate claude-desktop
```

The core comes from `go build` in the repo root (`CGO_ENABLED=0` on NixOS, whose loader isn't at the path a cgo build
names) or from `nix build .#pinboard`; point the setting Binary at it when it isn't on the PATH.
