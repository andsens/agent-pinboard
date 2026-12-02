# Development

## Parts

- **core** (Go, `pinboard serve`): keeps the boards under `$XDG_STATE_HOME/pinboard`, serves an HTTP API with
  server-sent events, and the MCP server agents pin through.
- **shared board rules** (`shared/board/`): what each pin kind lets the user do, what counts as queued, and the labels
  a board shows, as TypeScript without a UI. The Paseo plugin keeps a copy in `paseo/shared/board/` (`npm run sync`
  in `paseo/`), and a test there fails while the copy is behind.
- **Paseo bridge** (`paseo/`): starts the core, opens the board from a composer pill and sends the queued answers to
  the agent once it is idle.
- **Claude Code bridge** (`claude-desktop/`): the same for Claude Code sessions, as a plugin: starts the core, gives
  each session the pinboard tools under its own session ID, sends the queued answers once the session is idle, and
  draws the board in a pane beside the chat, opened from a band above the prompt.

The interfaces between them are in [contracts.md](contracts.md), with a fixture board in
[fixtures/board.json](fixtures/board.json).

## Core

```sh
go build -o pinboard .
./pinboard serve        # prints: listening http://127.0.0.1:<port>
go test ./... && go vet ./...
```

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
nix build .#pinboard         # the core
nix build .#paseo-plugin     # the Paseo plugin, starting the pinboard of the same flake
nix build .#claude-plugin    # the Claude Code plugin, starting the pinboard of the same flake
nix flake check              # builds the core and both plugins; the Go tests run in the core build
nix develop                  # go, gopls and nodejs
```

`packages.<system>.paseo-plugin` is the directory a Paseo plugins option takes, as in
`plugins.pinboard = inputs.pinboard.packages.${system}.paseo-plugin;`. In it,
`server/default-binary.ts` names the store path of the core. `server/default-paseo.ts` stays `paseo`, a name on
the PATH of the daemon; where the daemon has no `paseo` on its PATH, point the setting Paseo CLI at one, or replace
that file with the path of a paseo CLI in a copy of the package.

## Releasing

A release is a tag `v<major>.<minor>.<patch>` pushed on a commit of main:

```sh
git tag v0.2.0 && git push origin v0.2.0
```

The tag starts `.github/workflows/release.yml`. It checks that main contains the tag, runs `nix flake check` and
`scripts/bundle-plugins.sh`, which builds a core for Linux, macOS and Windows on x86 and arm. From that it makes:

- a commit of its own with the Claude Code plugin (`claude-desktop/`) and the cores in
  `cores/<os>-<arch>/`, outside main and without a parent, tagged `release-<tag>`, so the binaries stay out of the
  history of main. Claude Code installs plugins from Git, so its plugin needs the cores in a commit.
- a GitHub release of the tag with generated notes and the assets `pinboard-<os>-<arch>.tar.gz`
  (`bin/pinboard[.exe]`, as in the Nix package) and `SHA256SUMS`.
- a commit `chore: Release <tag>` for `stable`, the default branch on GitHub: the tree of the tag, with the tag
  written into `paseo/server/version.ts` and the plugin entry of `.claude-plugin/marketplace.json` pointed at the
  bundle commit (a `git-subdir` source with `ref` and `sha`). Its parents are the tag and the previous `stable`, so
  `stable` fast-forwards from release to release while main stays as it is.

Paseo installs and updates from `stable`, and its plugin downloads the core of the version in `version.ts` from the
release ([paseo/README.md](../paseo/README.md), Release install). The Claude Code marketplace and the flake input
`github:andsens/pinboard` read `stable` as well. Marketplace installs and `claude plugin update` see only released
versions. `claude-desktop/.claude-plugin/plugin.json` has no `version`, so Claude Code takes the commit the
marketplace pins as the version (its first 12 characters, shown in `/plugin`), and a new release is an update. A
failed run can be repeated after deleting the tag (`git push origin :refs/tags/<tag>`) and any `release-<tag>` it
pushed. Old `release-*` tags can be
deleted once nothing installs them.
