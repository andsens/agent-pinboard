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
