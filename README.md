# agent-pinboard

A board beside the chat where coding agents pin what they need from you: decisions, approvals, commands to run,
critical incidents, and the status of long work. You answer the pins in any order, and the agent gets the answers
the next time it is idle.

It runs on your machine as one small binary, with plugins for [Claude Code](#claude-code) and [Paseo](#paseo), and
an MCP server for [any other agent](#any-mcp-client).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/claude-desktop-dark.png">
  <img src="docs/images/claude-desktop-light.png" alt="A Claude Code session in the desktop app: the chat on the left with the Pinboard band above the prompt, the board of the session in the browser pane on the right" width="900">
</picture>

## Why

An agent that works for an hour asks for things along the way. In a chat they come one at a time, in the order the
agent thought of them, and each one scrolls out of view under the output that follows. Three questions at the end of
a long reply get one answer. A command to run sits in a code block four screens up. An agent that waits on an answer
stops, and one that doesn't wait guesses.

With several agents at work it gets worse: every session has asks of its own, and finding out which one waits on you
means reading each transcript.

The pinboard takes the asks out of the transcript. Each one is a pin that stays in place until it is dealt with, so
the board always shows what is open. The agent keeps working while you answer what you can, in the order that suits
you. Nothing interrupts a running turn: answers queue, you can take each one back until the agent has read it, and
they arrive together as one message. The chat is left with explanations and results.

## What goes on a board

| Pin | The agent uses it for | You can |
|---|---|---|
| **Decision** | A choice that blocks or steers the work, with options as shortcuts | Pick one or several options, type an answer, or both |
| **Approval** | A change to sign off, with diffs, text or images attached | Approve, reject, or comment |
| **Task** | Something only you can do, with a command to copy | Mark it done and paste the output back |
| **Question** | A question from a worker agent, relayed by its orchestrator | Answer as for a decision |
| **Critical** | Something the agent did that you must know about now: a secret let out, data lost beyond repair, an outward action taken by mistake | Acknowledge it; the agent can't remove it |
| **Status** | The state of long work, overwritten in place | Dismiss it |
| **Free-form** | Anything else, as sandboxed HTML with controls of its own | Use the controls |

Critical pins sit at the top and status lines at the bottom. A pin can carry a badge: `blocker` when the work waits on it,
`default` when the agent goes on with a stated default unless you object, `later` when it is needed before a point
the agent names. On any ask you can request a rephrase, and the agent rewrites the pin in place.

## Quick start

### Claude Code

The repository is a plugin marketplace. From a shell:

```sh
claude plugin install agent-pinboard --marketplace andsens/agent-pinboard
```

Or at the prompt of a session: `/plugin install agent-pinboard --marketplace andsens/agent-pinboard`. In the desktop
app: **+** next to the prompt box, Plugins, Add marketplace with `andsens/agent-pinboard`, then Add plugin.

A release carries the core for Linux, macOS and Windows on x86 and arm, so nothing else needs installing. The
binaries are not signed: macOS may quarantine the core and Windows SmartScreen may warn about it.

Start a session and give the agent something that needs a choice. A band above the prompt shows the board once the
first pin is up, and every board is at <http://127.0.0.1:48790/>. More in
[claude-desktop/README.md](claude-desktop/README.md).

### Paseo

Install the plugin from the tag of a release, `release-` followed by the version of the
[newest release](https://github.com/andsens/agent-pinboard/releases):

```sh
paseo plugin install github:andsens/agent-pinboard:paseo --ref release-v0.2.0
```

The release carries the core for Linux, macOS and Windows on x86 and arm, so nothing else needs installing. Update
with the tag of the newer release, `paseo plugin update agent-pinboard --ref release-<version>`: without `--ref`,
Paseo updates to the main branch, which has no cores.

With Nix, the flake has the plugin as a package that brings its own core:

```nix
plugins.agent-pinboard = inputs.agent-pinboard.packages.${system}.paseo-plugin;
```

Every agent then gets the pinboard tools, and a session that owns a board has a Pinboard pill above its composer
that opens the board in a panel beside the agent. Requires Paseo 0.18.0 or later. Installing from a checkout and the
settings are in [paseo/README.md](paseo/README.md).

### Any MCP client

Start the core and point the agent at its MCP server (streamable HTTP), with an ID of your choosing for the
session. In a `.mcp.json`, for example:

```sh
nix run github:andsens/agent-pinboard -- serve --listen 127.0.0.1:48790
```

```json
{ "mcpServers": { "pinboard": { "type": "http", "url": "http://127.0.0.1:48790/mcp?agent=my-session" } } }
```

Open <http://127.0.0.1:48790/> for the boards. Without a plugin nothing sends the answers by itself: type
`go pinboard` in the chat and the agent takes what is queued. Without Nix, build the core as in
[docs/development.md](docs/development.md).

## How answers reach the agent

1. The first pin of a session creates its board. Each session has one board.
2. An answer is queued on the board, where the pin shows it. Until the agent has it, you can take it back.
3. Once the agent is idle and the board has been quiet for 3 seconds, the plugin sends the queue as one message.
   While the agent works, the answers wait.
4. The agent can also read the board and take the answers it picks. An answer is handed over once, and its pin
   leaves the board.

An unanswered pin stays until you get to it, and the agent is told to read nothing into the silence.

## Where things live

The core listens on `127.0.0.1` only, and refuses writes and MCP calls from a web page of any other origin. Boards are JSON files under
`$XDG_STATE_HOME/agent-pinboard`, one per board. Nothing leaves the machine.

```
agent-pinboard serve [--listen <addr>] [--state <dir>] [--web <dir> | --dev <web-dir>] [--detach]
```

## Documentation

- [docs/development.md](docs/development.md): building, testing, dev mode, the Nix flake, releasing.
- [docs/contracts.md](docs/contracts.md): the pin model, the HTTP API, the MCP tools and the messages between the
  view and a host.
- [claude-desktop/README.md](claude-desktop/README.md), [paseo/README.md](paseo/README.md),
  [web/README.md](web/README.md): the Claude Code plugin, the Paseo plugin and the view.

## License

[MIT](LICENSE)
