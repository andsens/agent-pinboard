# Paseo bridge

The Paseo side of agent-pinboard (`docs/contracts.md`, sections 8 and 9), as a Paseo plugin. Modelled on the
beads-graph plugin.

| Path | What |
|---|---|
| `shared/contracts.ts` | The board label, the MCP server name, the RPCs (`core.url`, `board.go`), the subscription `boards.watch`, the settings |
| `server/core.ts` | Starting `agent-pinboard serve` once, reading its `listening` line, stopping it with the plugin; the base and MCP URLs |
| `server/boards.ts`, `server/sse.ts` | Following `GET /api/boards` and `/api/events` of the core |
| `server/labels.ts` | Mirroring board owners onto the label `agent-pinboard.board`; a label set by hand is a transfer |
| `server/agents.ts` | Watching the agents of the daemon, for the mirror |
| `server/go.ts` | Go: owner, flush, send, unflush on a failed send |
| `server/default-binary.ts`, `server/default-paseo.ts` | The core binary and paseo CLI used when the settings are empty; a Nix package replaces them with store paths |
| `client/protocol.ts` | The postMessage messages, the check that a message comes from the view, the view URL, what a link opens |
| `client/bridge.ts` | The host side of the protocol, without the DOM |
| `client/web.ts` | The iframe and `window` messaging (web only) |
| `client/use-host-bridge.ts` | The bridge wired to the RPC `board.go` |
| `client/board-panel.tsx` | The agent panel `board`: the view for the board of that agent |
| `client/session-pills.ts` | One composer pill per agent that owns a board, following agents and boards |
| `client/settings-screen.tsx` | Settings: binary, state directory, core URL, paseo CLI |
| `client/wait-for-plugin.ts` | Retrying an RPC while the plugin server starts |

Surfaces (`index.client.tsx`): the composer pill "Pinboard <waiting> · <queued> queued" on each agent that owns a
board opens the agent panel `board`; the Command Center item "Pinboard: this agent's board" does the same. The
settings screen sits under Settings > Plugins.

The plugin server starts the core on the first RPC, subscription or agent launch. Every interactive agent gets the
MCP server `pinboard` at `<core>/mcp?agent=<agent ID>` in `agent.open.before`, at the current address on every
launch. The pills and the panel go by the owners in the board list of the core; the label is a mirror, written with
`paseo agent update <agent> --label agent-pinboard.board=<board>` because the plugin SDK (0.18) can't write labels.

Dev mode: run `./agent-pinboard serve --dev web` in the repo root and put the URL it prints in the setting Core URL.
The plugin then starts no core, and agents get the MCP server of the dev core when they next open.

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
`server/default-binary.ts` with `export const DEFAULT_BINARY = "<store path>/bin/agent-pinboard";` and, when the
daemon has no `paseo` on its PATH, `server/default-paseo.ts` with the path of the paseo CLI.
