# Pinboard

A board beside the chat where coding agents pin what they need from you: decisions, approvals, commands to run,
critical incidents, and the status of long work. You answer the pins in any order, and the agent gets the answers
the next time it is idle.

It runs on your machine as one small binary, with plugins for [Claude Code](#claude-code) and [Paseo](#paseo).

<p>
<a href="docs/images/claude-desktop-dark.png"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/claude-desktop-dark.png">
  <img src="docs/images/claude-desktop-light.png" alt="A Claude Code session in the desktop app: the chat on the left with the Pinboard band above the prompt, the board of the session in the Pinboard pane on the right" width="49%">
</picture></a>
<a href="docs/images/paseo-dark.png"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/paseo-dark.png">
  <img src="docs/images/paseo-light.png" alt="The same board in Paseo: the agent chat on the left with the Pinboard pill above the composer, the board drawn natively in the panel on the right" width="49%">
</picture></a>
</p>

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

## Quick start

### Claude Code

The repository is a plugin marketplace. From a shell:

```sh
claude plugin install pinboard --marketplace andsens/pinboard
```

Or at the prompt of a session: `/plugin install pinboard --marketplace andsens/pinboard`. In the desktop
app: **+** next to the prompt box, Plugins, Add marketplace with `andsens/pinboard`, then Add plugin.

On first start the plugin downloads the core of its release for Linux, macOS or Windows (x86 or arm) from GitHub
and checks it against the release checksums, so nothing else needs installing. Where that can't work (no network, a
platform without a core), point the setting Binary (`/plugin configure pinboard@pinboard`) at a `pinboard` binary.
The binaries are not signed: macOS may quarantine the core and Windows SmartScreen may warn about it.

Start a session and give the agent something that needs a choice. A band above the prompt shows the board once the
first pin is up. More in
[claude-code/README.md](claude-code/README.md).

### Paseo

Requires Paseo 0.18.0 or later. In a terminal on the machine that runs the Paseo daemon:

```sh
paseo plugin install github:andsens/pinboard:paseo
```

That installs the latest release. When the plugin first starts, it downloads the core for your platform (Linux, macOS
or Windows, x86 or arm) and checks it against the checksums of the release, so there is nothing else to install.
Restart open agents so they pick up the pinboard tools.

To update, run `paseo plugin update pinboard`. The plugin downloads the core of the new release on its next start.

Using it:

- Give an agent something that needs a choice. Once its first pin is up, a **Pinboard** pill appears above the
  composer and opens the board in a panel beside the agent. The pill shows a dot while something on the board is new.
- The panel works in every Paseo client: desktop, web, iOS and Android.
- Settings are under Settings > Plugins > Pinboard.

## What goes on a board

| Pin | The agent uses it for | You can |
|---|---|---|
| **Decision** | A choice that blocks or steers the work, with options as shortcuts | Pick one or several options, type an answer, or both |
| **Approval** | A change to sign off, with diffs, text or images attached | Approve, reject, or comment |
| **Task** | Something only you can do, with a command to copy | Mark it done and paste the output back |
| **Question** | A question from a worker agent, relayed by its orchestrator | Answer as for a decision |
| **Critical** | Something the agent did that you must know about now: a secret let out, data lost beyond repair, an outward action taken by mistake | Acknowledge it; the agent can't remove it |
| **Status** | The state of long work, overwritten in place | Dismiss it |

Critical pins sit at the top and status lines at the bottom. A pin can carry a badge: `blocker` when the work waits on it,
`default` when the agent goes on with a stated default unless you object, `later` when it is needed before a point
the agent names. On any ask you can request a rephrase, and the agent rewrites the pin in place.

Pins point at what the agent made with links (an issue, a commit, a file, a message, a transcript, a URL) and, on
an approval, with attachments (diffs, text, images). A press on a link opens what the board can open (a URL, a commit
on GitHub, the agent of a message) and copies the rest.

## Other installs

### Paseo with Nix

Take the plugin from the flake. It brings its own core and downloads nothing. With the NixOS module of Paseo
(`nixosModules.paseo` of `github:getpaseo/paseo`):

```nix
# flake inputs
pinboard.url = "github:andsens/pinboard";
# NixOS configuration
services.paseo.settings = {
  pluginsEnabled = true;
  plugins.pinboard = {
    source = "directory";
    path = "${inputs.pinboard.packages.${pkgs.stdenv.hostPlatform.system}.paseo-plugin}";
  };
};
```

`services.paseo.settings` replaces `config.json` of the daemon on every start, so the rest of the Paseo settings
go there too. The flake builds its packages for `x86_64-linux` and `aarch64-linux` only.

To work on the plugin itself, install it from a checkout as `pinboard-dev`: see Dev plugin in
[paseo/README.md](paseo/README.md).

## How answers reach the agent

1. The first pin of a session creates its board. Each session has one board.
2. An answer is queued on the board, where the pin shows it. Until the agent has it, you can take it back.
3. Once the agent is idle and the board has been quiet for 3 seconds, the plugin sends the queue as one message.
   While the agent works, the answers wait.
4. The agent can also read the board and take the answers it picks. An answer is handed over once, and its pin
   leaves the board.

An unanswered pin stays until you get to it, and the agent is told to read nothing into the silence.

## Where things live

Each plugin runs a core of its own. A core listens on `127.0.0.1` only, on port 48790 for Paseo and 48791 for
Claude Code unless the setting Port of the plugin names another, and refuses every request from a web page of any other origin or with a `Host` header that names another host. Boards are JSON files, one per board, under
`$XDG_STATE_HOME/pinboard` (`~/.local/state/pinboard` without that variable), `~/Library/Application Support/pinboard`
on macOS or `%LOCALAPPDATA%\pinboard` on Windows: those of Paseo agents in `paseo/` there, those of Claude Code
sessions in `claude-code/`. Each of the two is the state directory of one core. Nothing leaves the machine.
Boards of 0.2.x lie in the directory above the two and are not moved: see Updating from 0.2.x in
[paseo/README.md](paseo/README.md), which has the commands that move them, and in
[claude-code/README.md](claude-code/README.md).

A core writes its address to `core.json` in its state directory. Every interactive Paseo agent that the plugin
gives the pinboard tools, and every Claude Code session whose plugin has a core, has that address in the
environment as `PINBOARD_URL` ([docs/contracts.md](docs/contracts.md), section 6), which scripts read in place of a
port. `pinboard stop` asks the core of a
state directory to exit.

```
pinboard serve [--listen <addr>] [--state <dir>] [--detach]
pinboard stop [--state <dir>]
pinboard --version
```

## Documentation

- [docs/development.md](docs/development.md): building, testing, the Nix flake, releasing.
- [docs/contracts.md](docs/contracts.md): the pin model, the HTTP API and the MCP tools.
- [claude-code/README.md](claude-code/README.md), [paseo/README.md](paseo/README.md): the Claude Code plugin
  and the Paseo plugin.

## License

[MIT](LICENSE)
