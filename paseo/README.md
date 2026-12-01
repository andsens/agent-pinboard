# Paseo bridge

The Paseo side of agent-pinboard (`docs/contracts.md`, sections 8 and 9), as a Paseo plugin. Modelled on the
beads-graph plugin.

| Path | What |
|---|---|
| `shared/contracts.ts` | The board label, the MCP server name, the RPC `core.url`, the subscription `boards.watch`, the settings |
| `server/core.ts` | Starting `agent-pinboard serve` once (or a dev core from a checkout), reading its `listening` line, stopping it with the plugin; the base and MCP URLs |
| `server/checkout.ts`, `server/packaged.ts` | Whether this copy is the dev plugin, and the checkout it was installed from |
| `server/boards.ts`, `server/sse.ts` | Following `GET /api/boards` and `/api/events` of the core |
| `server/labels.ts` | Mirroring board owners onto the label `agent-pinboard.board`; a label set by hand is a transfer |
| `server/agents.ts` | Watching the agents of the daemon and their status, for the mirror and delivery |
| `server/deliver.ts` | Implicit Go: the queue of a board to its owner once the owner is idle and the board quiet for 3 seconds; flush, send, unflush on a failed send |
| `server/default-binary.ts`, `server/default-paseo.ts` | The core binary and paseo CLI used when the settings are empty; a Nix package replaces them with store paths |
| `client/protocol.ts` | The postMessage messages, the check that a message comes from the view, the view URL, what a link opens |
| `client/bridge.ts` | The host side of the protocol, without the DOM |
| `client/web.ts` | The iframe and `window` messaging (web only) |
| `client/use-host-bridge.ts` | The bridge wired to the panel |
| `client/board-panel.tsx` | The agent panel `board`: the view for the board of that agent |
| `client/session-pills.ts` | One composer pill per agent that owns a board, following agents and boards |
| `client/settings-screen.tsx` | Settings: binary, state directory, core URL, checkout, paseo CLI |
| `client/wait-for-plugin.ts` | Retrying an RPC while the plugin server starts |

Surfaces (`index.client.tsx`): the composer pill "Pinboard" on each agent that owns a board opens the agent panel
`board`; the Command Center item "Pinboard: this agent's board" does the same. The settings screen sits under
Settings > Plugins.

The plugin server starts the core on the first RPC, subscription or agent launch. Every interactive agent gets the
MCP server `pinboard` at `<core>/mcp?agent=<agent ID>` in `agent.open.before`, at the current address on every
launch. The pills and the panel go by the owners in the board list of the core; the label is a mirror, written with
`paseo agent update <agent> --label agent-pinboard.board=<board>` because the plugin SDK (0.18) can't write labels.

Queued answers go to the owner of the board without a Go button: when the owner is idle and the board has had no
answer change for 3 seconds, the plugin flushes the queue and sends it as one message. While the owner runs, the
answers wait in the core and can be taken back on the board.

## Dev plugin

As with `beads-graph-dev`, the checkout installs as a second plugin, `agent-pinboard-dev`, beside the packaged
`agent-pinboard`, and only one of the two is enabled at a time. From a checkout the plugin starts the core from that
checkout with `serve --dev web`: the view rebuilds on every change under `web/src` or `web/static` and open boards
reload. It uses the same state directory as the packaged plugin, so boards, pins and queues carry over. The core is
built from the checkout inside `nix develop`, or is the binary in the setting Binary when that is set. A reload of the
plugin rebuilds and restarts the core.

Once, in the checkout (the view build needs its packages):

```sh
cd ~/Workspace/agent/agent-pinboard/web && nix develop -c npm ci
paseo plugin install ~/Workspace/agent/agent-pinboard/paseo --id agent-pinboard-dev
```

Switch to the dev plugin, and back:

```sh
paseo plugin disable agent-pinboard && paseo plugin enable agent-pinboard-dev
paseo plugin disable agent-pinboard-dev && paseo plugin enable agent-pinboard
```

After a change to the plugin or the Go code: `paseo plugin reload agent-pinboard-dev`. Open agents reopen with the
MCP address of the running core before their next prompt. The plugin finds its checkout in the daemon config
(`$PASEO_HOME/config.json`, default `~/.paseo`); with several checkouts installed, name one in the setting Checkout.
The first start may take a few minutes while `nix develop` fetches Go and Node; `paseo plugin logs agent-pinboard-dev`
shows how it goes.

A core started by hand works too: run `./agent-pinboard serve --dev web` in the repo root and put the URL it prints in
the setting Core URL. The plugin then starts no core.

The view frame only reaches the plugin through messages from its own window at the origin of the core; a free-form
pin posting to `top` is ignored. WebRTC in the frame stays on (contract, Open points).

```sh
nix shell nixpkgs#nodejs
npm ci
npm run typecheck
npm test            # PINBOARD_BIN=/path/to/agent-pinboard also runs tests/real-core.test.ts against a real core
npm run build       # bundles both entries to dist/ as a check of the import rules; Paseo compiles the source itself
```

Packaging: ship `paseo-plugin.json`, `OVERVIEW.md`, `index.client.tsx`, `index.server.ts`, `client/`, `server/` and
`shared/` (the `files` of `package.json`); all imports are the host's, so no `node_modules`. Replace
`server/default-binary.ts` with `export const DEFAULT_BINARY = "<store path>/bin/agent-pinboard";`,
`server/packaged.ts` with `export const PACKAGED = true;` and, when the daemon has no `paseo` on its PATH,
`server/default-paseo.ts` with the path of the paseo CLI.
