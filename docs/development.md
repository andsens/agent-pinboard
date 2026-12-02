# Development

## Parts

- **core** (Go, `agent-pinboard serve`): keeps the boards under `$XDG_STATE_HOME/agent-pinboard`, serves the view, an
  HTTP API with server-sent events, and the MCP server agents pin through.
- **view** (`web/`): the board in the browser.
- **Paseo bridge** (`paseo/`): starts the core, opens the board from a composer pill and sends the queued answers to
  the agent once it is idle.
- **Claude Code bridge** (`claude-desktop/`): the same for Claude Code sessions, as a plugin: starts the core, gives
  each session the pinboard tools under its own session ID, sends the queued answers once the session is idle, and
  opens the board in the browser pane of the desktop app from a band above the prompt.

The interfaces between them are in [contracts.md](contracts.md), with a fixture board in
[fixtures/board.json](fixtures/board.json).

## Core

```sh
go build -o agent-pinboard .
./agent-pinboard serve        # prints: listening http://127.0.0.1:<port>
go test ./... && go vet ./...
```

## View

TypeScript bundled by esbuild, in `web/` (details in [web/README.md](../web/README.md)):

```sh
cd web
npm ci
npm run build        # web/dist, which serve finds when run from the repo root
npm run typecheck && npm test
```

Dev mode, for working on the view while agents use the board:

```sh
./agent-pinboard serve --dev web    # builds web/dist, rebuilds on every change under web/src or web/static
```

Open views reload themselves after each rebuild and come back to the same board, scroll position and expanded
details. Without a core, `cd web && npm run dev` serves the view against the fixture board, with a stub host at
`/dev/host.html` that plays the Paseo bridge side (delivery, open-link, open-session) and logs every message.

## Paseo bridge

TypeScript in `paseo/` (details, and the dev plugin, in [paseo/README.md](../paseo/README.md)):

```sh
cd paseo
npm ci
npm run typecheck && npm test && npm run build
```

## Claude Code bridge

One hooks module in `claude-desktop/` (details in [claude-desktop/README.md](../claude-desktop/README.md)):

```sh
claude --plugin-dir claude-desktop
claude plugin validate claude-desktop
```

## Nix

The flake builds the parts:

```sh
nix build .#agent-pinboard   # the core, with the view at share/agent-pinboard/web, where serve finds it
nix build .#paseo-plugin     # the Paseo plugin, starting the agent-pinboard of the same flake
nix build .#claude-plugin    # the Claude Code plugin, starting the agent-pinboard of the same flake
nix flake check              # builds the core, the view and both plugins; the Go tests run in the core build
nix develop                  # go, gopls and nodejs
```

`packages.<system>.paseo-plugin` is the directory a Paseo plugins option takes, as in
`plugins.agent-pinboard = inputs.agent-pinboard.packages.${system}.paseo-plugin;`. In it,
`server/default-binary.ts` names the store path of the core. `server/default-paseo.ts` stays `paseo`, a name on
the PATH of the daemon; where the daemon has no `paseo` on its PATH, point the setting Paseo CLI at one, or replace
that file with the path of a paseo CLI in a copy of the package.

## Releasing

A release is a tag `v<version>` pushed to GitHub; the tag is the only version, with nothing to bump first.

```sh
git tag v0.2.0 && git push origin v0.2.0
```

The workflow `.github/workflows/release.yml` then runs `nix flake check` and `scripts/bundle-plugins.sh`, which puts
the Claude Code plugin (`claude-desktop/`) and the Paseo plugin (`paseo/`) together, each with the view and a core for
Linux, macOS and Windows on x86 and arm (`cores/<os>-<arch>/`; Git stores the cores once). It commits that bundle as a
commit of its own, outside main and without a parent, tagged `release-<tag>`, so the binaries stay out of the history
of main. It points the plugin entry of `.claude-plugin/marketplace.json` on main at that commit (a `git-subdir` source
with `ref` and `sha`, committed by the workflow), and makes a GitHub release with generated notes. Old `release-*`
tags can be deleted once nothing installs them. Marketplace installs and `claude plugin update` see only released
versions. `claude-desktop/.claude-plugin/plugin.json` has no `version`, so Claude Code takes the commit the
marketplace pins as the version (its first 12 characters, shown in `/plugin`), and a new release is an update. Paseo
installs from the same tag, `paseo plugin install github:andsens/agent-pinboard:paseo --ref release-<tag>`
([paseo/README.md](../paseo/README.md), Release install).
