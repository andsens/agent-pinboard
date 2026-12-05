# Development

## Parts

- **board library** (`board/`): the pin model, the rules, the store that keeps each board in a file of the state
  directory, the tools and the texts for agents, as TypeScript with no process of its own. Both plugins carry a
  generated copy.
- **shared board rules** (`shared/board/`): what each pin kind lets the user do, what counts as queued, and the labels
  a board shows, as TypeScript without a UI. The Paseo plugin keeps a copy in `paseo/shared/board/` (`npm run sync`
  in `paseo/`), and a test there fails while the copy is behind.
- **Paseo bridge** (`paseo/`): keeps the boards with the board library, in `paseo/` of the state directory, gives
  every agent the pinboard tools, opens the board from a composer pill and sends the queued answers to the agent once
  it is idle.
- **Claude Code bridge** (`claude-code/`): the same for Claude Code sessions, as a plugin: every session keeps the
  boards with the board library, in `claude-code/` of the state directory, gets the pinboard tools under its own
  session ID, sends the queued answers once it is idle, and draws the board in a pane beside the chat, opened from a
  band above the prompt.

The interfaces between them are in [contracts.md](contracts.md), with a fixture board in
[fixtures/board.json](fixtures/board.json).

## Board library

TypeScript in `board/` (details in [board/README.md](../board/README.md)): the pin model, the rules, the store and
the tools, for the plugins to keep the boards themselves.

```sh
cd board
npm ci
npm run typecheck && npm test
```

Each plugin carries a committed copy in a generated folder (`paseo/server/board/`, `claude-code/hooks/board/`),
since a plugin installs as its folder alone. After a change in `board/`, run `node scripts/sync-board.mjs`; with `--check` it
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

It needs Claude Code 2.1.334 or newer. `scripts/claude-code/multi-session.sh` runs several headless sessions on
one temporary state directory and checks that no pin is lost; `claude-code/README.md` says what it needs.

## Nix

The flake builds the two plugins; it has no default package.

```sh
nix build .#paseo-plugin     # the Paseo plugin
nix build .#claude-plugin    # the Claude Code plugin
nix flake check              # builds both
nix develop                  # nodejs
```

`packages.<system>.paseo-plugin` is the directory a `plugins` entry of the Paseo `config.json` takes as `path`,
as in Nix install in [paseo/README.md](../paseo/README.md). In it, `server/default-paseo.ts` stays `paseo`, a name on
the PATH of the daemon; where the daemon has no `paseo` on its PATH, point the setting Paseo CLI at one, or replace
that file with the path of a paseo CLI in a copy of the package.

## CI

`.github/workflows/ci.yml` runs on every push to main and every pull request into main:

- on Linux, in the dev shell of the flake: `nix flake check`, the board library commands above,
  `node scripts/sync-board.mjs --check`, the Paseo commands above, and `claude plugin validate --profile directory --strict`
  and `claude plugin test` on `claude-code` with the newest Claude Code from npm. The profile adds the checks of the
  plugin directory that the command knows; the rules the directory has for a hooks module are applied only by its
  developer portal, at a submission.
- on Windows and macOS, with Node 24 from `actions/setup-node` (the major version of the dev shell): the board
  library commands and the Paseo commands above, without the build. The Paseo plugin runs there, with the Node
  storage of the board library. The checks of POSIX file modes are skipped on Windows, which has none.

It leaves out `scripts/claude-code/multi-session.sh`, which needs real sessions, and a type check of `claude-code/`,
whose `tsconfig.json` Claude Code writes when it loads the plugin. `.gitattributes` makes every checkout LF, since
the board tests compare files of the checkout byte for byte. `.github/dependabot.yml` asks for weekly pull requests
into main for the actions and for the npm packages of `board/` and `paseo/`.

## Releasing

A release is a tag `v<major>.<minor>.<patch>` pushed on a commit of main:

```sh
git tag v0.4.0 && git push origin v0.4.0
```

The tag starts `.github/workflows/release.yml`, which:

1. checks that the tag is `v<major>.<minor>.<patch>`, that main contains the tagged commit, and that the tag is a
   higher version than every other release tag, since `stable` fast-forwards to each release;
2. checks that `ci.yml` has a green run for the tagged commit, started by a push of that commit to main. When it
   refuses because CI still runs, wait for the run to turn green and run the release run again from the Actions
   page;
3. makes a commit `chore: Release <tag>` for `stable`, the default branch on GitHub: the tree of the tag, with the
   tag written into `paseo/server/version.ts` and the version (the tag without its `v`) into
   `claude-code/.claude-plugin/plugin.json`, and without `claude-code/tests`, which the plugin directory would
   read as part of the hooks module. Its parents are the tag and the previous `stable`, so `stable`
   fast-forwards from release to release while main stays as it is;
4. makes a GitHub release of the tag with generated notes and no assets, unless the release exists already from
   an earlier run;
5. pushes that commit to `stable`, so `stable` moves only after the release exists.

Nothing is built or uploaded: each plugin installs as its folder. A ruleset keeps `v*` tags from being moved or
deleted, so a tag on a commit whose CI failed is spent: fix main and tag the next version. A run that failed in a
later step, the push to `stable` included, can be run again from the Actions page on the same tag: it keeps the
release it made and finishes the push.

Paseo installs and updates from `stable`, and the Paseo plugin names its release in its log. The Claude Code
marketplace and the flake input `github:andsens/pinboard` read `stable` as well: the plugin entry of
`.claude-plugin/marketplace.json` is a `git-subdir` source with `ref` `stable` and no `sha`, since the release commit
can't name its own hash. Claude Code takes the `version` of `plugin.json` as the version of the plugin, so `/plugin`
shows the release, and `claude plugin update` sees each release as an update. A checkout of main has no version in
either file.
