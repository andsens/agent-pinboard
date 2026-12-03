# Development

## Parts

- **core** (Go, `pinboard serve`): keeps the boards in the state directory (`$XDG_STATE_HOME/pinboard` on Linux), serves an HTTP API with
  server-sent events, and the MCP server agents pin through.
- **shared board rules** (`shared/board/`): what each pin kind lets the user do, what counts as queued, and the labels
  a board shows, as TypeScript without a UI. The Paseo plugin keeps a copy in `paseo/shared/board/` (`npm run sync`
  in `paseo/`), and a test there fails while the copy is behind.
- **Paseo bridge** (`paseo/`): keeps the boards itself with the board library, in `paseo/` of the state directory,
  gives every agent the pinboard tools, opens the board from a composer pill and sends the queued answers to the agent
  once it is idle.
- **Claude Code bridge** (`claude-code/`): the same for Claude Code sessions, as a plugin: starts a core of its own, in `claude-code/` of the
  state directory, gives
  each session the pinboard tools under its own session ID, sends the queued answers once the session is idle, and
  draws the board in a pane beside the chat, opened from a band above the prompt.

The interfaces between them are in [contracts.md](contracts.md), with a fixture board in
[fixtures/board.json](fixtures/board.json).

## Core

```sh
go build -o pinboard .
./pinboard serve --state "$(mktemp -d)"   # prints: listening http://127.0.0.1:<port>
go test ./... && go vet ./...
```

One core serves a state directory at a time. A bare `./pinboard serve` takes the default state directory, which no
plugin uses: the cores of the plugins keep theirs in `paseo/` and `claude-code/` inside it.
`./pinboard stop --state <dir>` ends a core.

## Board library

TypeScript in `board/` (details in [board/README.md](../board/README.md)): the pin model, the rules, the store and
the tools of the core as a library without HTTP, for the plugins to keep the boards themselves. The Paseo plugin
uses it.

```sh
cd board
npm ci
npm run typecheck && npm test
```

Each plugin that uses the library carries a committed copy in a generated folder (`paseo/server/board/`), since a
plugin installs as its folder alone. After a change in `board/`, run `node scripts/sync-board.mjs`; with `--check` it
fails while a copy is out of step, which CI runs.

## Paseo bridge

TypeScript in `paseo/` (details, and the dev plugin, in [paseo/README.md](../paseo/README.md)):

```sh
cd paseo
npm ci
npm run typecheck && npm test && npm run build
```

## Claude Code bridge

One hooks module in `claude-code/` (details in [claude-code/README.md](../claude-code/README.md)):

```sh
claude --plugin-dir claude-code
claude plugin validate claude-code
claude plugin test claude-code
```

From a checkout the plugin starts `pinboard` from the PATH, or the binary of the setting Binary. Point Binary at
the core built from the same checkout: the plugin finds its core through `core.json` and the `id` in the answer of
`GET /api/health`. A core of 0.2.x writes no `core.json` and answers the health with a bare `204`, and the plugin
doesn't start a binary that knows no `--version`.

## Nix

The flake builds the parts:

```sh
nix build .#pinboard         # the core
nix build .#paseo-plugin     # the Paseo plugin
nix build .#claude-plugin    # the Claude Code plugin, starting the pinboard of the same flake
nix flake check              # builds the core and both plugins; the Go tests run in the core build
nix develop                  # go, gopls and nodejs
```

`packages.<system>.paseo-plugin` is the directory a `plugins` entry of the Paseo `config.json` takes as `path`,
as in Paseo with Nix in the [README](../README.md). In it, `server/default-paseo.ts` stays `paseo`, a name on
the PATH of the daemon; where the daemon has no `paseo` on its PATH, point the setting Paseo CLI at one, or replace
that file with the path of a paseo CLI in a copy of the package.

## CI

`.github/workflows/ci.yml` runs on every push to main and every pull request into main:

- on Linux, in the dev shell of the flake: `nix flake check`, `go vet ./...`, `go test -race ./...`, the board
  library commands above, `node scripts/sync-board.mjs --check`, the Paseo commands above, and
  `claude plugin validate` and `claude plugin test` on `claude-code` with the newest Claude Code from npm.
- on Windows and macOS: `go test ./...`. `.gitattributes` makes every checkout LF, since a Go test compares a file
  of the checkout with a string.

It leaves out `scripts/test-claude-download.sh` and a type check of `claude-code/`, whose `tsconfig.json` Claude
Code writes when it loads the plugin. `.github/dependabot.yml` asks for weekly pull requests into main for the
actions and for the npm packages of `paseo/`.

## Releasing

A release is a tag `v<major>.<minor>.<patch>` pushed on a commit of main:

```sh
git tag v0.2.0 && git push origin v0.2.0
```

The tag starts `.github/workflows/release.yml`. It checks that main contains the tag and that `ci.yml` has a green
run for the tagged commit, started by a push of that commit to main. When that step refuses because CI still
runs, wait for the run to turn green and run the release run again from the Actions page. A ruleset keeps `v*` tags
from being moved or deleted, so a tag on a commit whose CI failed is spent: fix main and tag the next version. It then runs `nix flake check` and `scripts/bundle-plugins.sh`, which builds a core for Linux,
macOS and Windows on x86 and arm. From that it makes:

- a GitHub release of the tag with generated notes and the assets `pinboard-<os>-<arch>.tar.gz`
  (`bin/pinboard[.exe]`, as in the Nix package) and `SHA256SUMS`. The script fails on an asset over 4 MiB, the most
  the Claude Code plugin reads in one piece.
- a build provenance attestation of each archive, signed through GitHub (`actions/attest-build-provenance`). It ties
  the archive to this repository, the workflow and the commit of the tag. To check a downloaded core:
  `gh attestation verify pinboard-linux-amd64.tar.gz --repo andsens/pinboard`.
- a commit `chore: Release <tag>` for `stable`, the default branch on GitHub: the tree of the tag, with the tag
  written into `paseo/server/version.ts` and the version (the tag without its `v`) into
  `claude-code/.claude-plugin/plugin.json`. Its parents are the tag and the previous `stable`, so `stable`
  fast-forwards from release to release while main stays as it is. `stable` moves only after the release exists.

No binary goes into a commit. The Paseo plugin needs no core and only names the release in its log. The Claude Code
plugin, as installed from `stable`, downloads the core of its version from the release on first start, checks it against `SHA256SUMS` and keeps it in
`$XDG_CACHE_HOME/pinboard/cores/<tag>/<os>-<arch>/` ([claude-code/README.md](../claude-code/README.md)). A checkout of main has no version in
either file and never downloads.

Paseo installs and updates from `stable`. The Claude Code marketplace and the flake input `github:andsens/pinboard`
read `stable` as well: the plugin entry of `.claude-plugin/marketplace.json` is a `git-subdir` source with `ref`
`stable` and no `sha`, since the release commit can't name its own hash. Claude Code takes the `version` of
`plugin.json` as the version of the plugin, so `/plugin` shows the release, and `claude plugin update` sees each
release as an update. A failed run can be run again from the Actions page, on the same tag; when the tagged commit
is at fault, fix main and tag the next version.

`scripts/test-claude-download.sh` runs the download of the Claude Code plugin for real against the assets served on
127.0.0.1, with `PINBOARD_RELEASES_URL` in place of the GitHub releases and a headless `claude -p` in a config folder
of its own. `claude plugin test claude-code` covers the same path against a mocked engine.
