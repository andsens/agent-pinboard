# agent-pinboard

A board where agents pin what needs the user: decisions, leaks, status updates, approvals, tasks to do on the host,
questions relayed from workers, and free-form HTML pins. The user answers pins on the board in any order. Answers
queue until the user presses Go or the agent reads the board, then reach the agent as one message.

Parts:

- **core** (Go, `agent-pinboard serve`): keeps the boards under `$XDG_STATE_HOME/agent-pinboard`, serves the view, an
  HTTP API with server-sent events, and the MCP server agents pin through.
- **view** (`web/`): the board in the browser.
- **Paseo bridge** (`paseo/`): starts the core, opens the board from a composer pill and sends the queued answers to
  the agent on Go.

The interfaces between them are in [docs/contracts.md](docs/contracts.md), with a fixture board in
[docs/fixtures/board.json](docs/fixtures/board.json).

The core is built and tested with Go:

```sh
go build -o agent-pinboard .
./agent-pinboard serve        # prints: listening http://127.0.0.1:<port>
go test ./... && go vet ./...
```

The view is TypeScript bundled by esbuild, in `web/` (details in [web/README.md](web/README.md)):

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
`/dev/host.html` that plays the Paseo bridge side (Go, open-link, open-session) and logs every message.

The Paseo bridge is TypeScript in `paseo/` (details in [paseo/README.md](paseo/README.md)):

```sh
cd paseo
npm ci
npm run typecheck && npm test && npm run build
```
