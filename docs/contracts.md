# Contracts

The interfaces between the parts of Pinboard. Each part is built and tested against these, and against the
fixture, without waiting for another part. A change here is a change for every part: say so in the commit message.

## 1. Parts

- **core** (Go, module `github.com/andsens/pinboard`, binary `pinboard`): keeps the boards on disk,
  serves an HTTP API, and serves the MCP server agents pin through. It serves no page of its own.
- **host bridge** (`paseo/` for Paseo, `claude-code/` for Claude Code): starts a core of its own, with a state
  directory of its own (section 3), draws the board natively
  (the Paseo board panel, the Claude Code pane), gives agents the MCP server, and sends queued answers to the agent
  once it is idle (section 7).
- **shared board rules** (`shared/board/`): what each kind lets the user do, what counts as queued, and the labels a
  board shows, as TypeScript without a UI (section 6, The board).
- **agents**: pin, update and retract pins, and read answers, through MCP (section 5).

```
agents ──MCP──▶ core ──HTTP + SSE──▶ host bridge (native board) ── harness (Paseo, Claude Code)
                 ▲                          │
                 └──── HTTP (answers, flush) ┘
```

Data flow, in short: an agent pins something on the board of the session it runs in. The user answers pins on the board in any
order; each answer is queued in the core. The queue goes to the agent in one of two ways: once the agent is idle and
the board has been quiet for a moment, the bridge takes the queue from the core and sends it to the agent as one
message; or the agent takes the answers it picks through MCP. Answered pins then leave the board.

## 2. Pins

A pin is one thing on a board that needs the user or that they should see. Pins keep the order they were pinned in; an
update keeps a pin where it is.

### Common fields

| Field | Type | Meaning |
|---|---|---|
| `id` | string | `p` and a number the board counts up from 1; never reused on that board |
| `kind` | string | `decision`, `critical`, `status`, `approval`, `task` or `question` |
| `summary` | string | what the pin is about, plain text on one line, at most 160 characters |
| `detail` | string | optional; markdown, at most 4,000 characters; the board shows it folded and expands it on a click |
| `links` | list | optional, at most 10; see below |
| `from` | object | who pinned it: `agent` (the agent ID from `?agent=`, section 5) and optional `name` (at most 60) |
| `createdAt`, `updatedAt` | string | RFC 3339 |
| `revision` | number | 1 when pinned, one more after every `pin_update` |
| `previous` | object | after an update: `revision`, `summary`, `detail` and the kind fields as they were before the latest update; left out at revision 1 |
| `changed` | boolean | `true` after an update the board should highlight (section 4) until the board reports it seen; left out when false |
| `unseen` | boolean | `true` on a new pin until the board reports it seen or the user answers it; never on a status pin; left out when false. The board draws nothing for it |
| `draft` | object | optional; what the user has typed or picked and not yet sent (section 4) |
| `answer` | object | optional; the answer queued for the agent (section 4) |
| `rephrase` | object | optional; `note` (text, may be empty) and `at`: the user asked for a rephrase, the agent has it, and the new wording is still to come |

Kind fields left out when empty, as are the optional common fields.

Links: `{"kind": "…", "target": "…", "label": "…"}`, `target` at most 500 characters, `label` optional (at most 80).
Kinds and targets:

| `kind` | `target` |
|---|---|
| `issue` | an issue ID of the tracker in use (`bd-12`), or the http(s) URL of the issue |
| `commit` | `<owner>/<repo>@<sha>` |
| `file` | `path` or `path:line` |
| `message` | the ID of an earlier message in the transcript of the session, as the harness names it |
| `transcript` | a transcript: a file path or a harness session ID, for subagents and workers |
| `url` | an `http`/`https` URL |

Links and attachments (on an approval) are how an agent points at its output, artifacts and files. A press on a link
opens what the host can open and copies the rest: a `url`, and an `issue` or `commit` given as an http(s) URL, open
outside; a `commit` as `<owner>/<repo>@<sha>` opens on GitHub; a `message` or `transcript` that names an agent of the
host opens that agent; any other target (a file path, an issue ID, a transcript file) goes to the clipboard
(section 7).

### Kinds

| Kind | Kind fields | The user can |
|---|---|---|
| `decision` | `options`: optional, at most 6, each `id` (at most 20), `label` (at most 60), optional `description` (at most 160); `multiple`: `true` to let the user pick several options (needs at least 2); `maxChoices`: optional with `multiple`, from 2 to the number of options; `badge`: optional, `blocker`, `default` or `later` (below) | `answer` with one option (with `multiple`: any number of them, at most `maxChoices`), typed text, or both; `rephrase`; `dismiss` |
| `critical` | none: what happened goes in `summary` and `detail` | `acknowledge`, with optional text |
| `status` | none | `dismiss` |
| `approval` | `attachments`: at most 5 (below) | `approve` or `reject`, each with optional text; `answer` with text only, neither approve nor reject, for the agent to read; `rephrase`. Reject takes the place of dismiss |
| `task` | `command`: optional, at most 2,000 characters, shown with a copy button; `paste`: `true` to show a box for pasting output back; `warning`: optional, at most 160, shown beside the paste box (for example, check the output for private data) | `done`, with optional pasted `output` (at most 16,000) and text; `answer` with text only (can't do it, did something else); `rephrase`; `dismiss` |
| `question` | `options`, `multiple`, `maxChoices` and `badge` as for a decision; `source`: `agent` (the worker agent ID, at most 200), optional `name` (at most 60) and `transcript` (a link target as for `transcript`) | as for a decision |

Every text the user sends with an answer is at most 4,000 characters, apart from task `output`. Every action carries
the text the user typed on the pin, if any: a dismiss, a reject or a rephrase as much as an answer (for a rephrase it is
the note on what is unclear).

- **decision**: a question with an answer line right there. A click on an option is the whole answer and queues at
  once, with whatever was typed; typed text alone is one more answer. When the agent sets `multiple`, the user ticks
  any number of options (at most `maxChoices`) and sends them together, with whatever was typed.
  The agent may set a `badge`: `blocker` when its work waits on the answer, `default` when it goes on with
  a default stated in the pin unless the user overrides it, `later` when it needs the answer before a point the pin
  names. A badge marks the pin and keeps it in its place; `pin_update` with `badge: ""` takes it off.
- **critical**: something the agent did that can't be quietly fixed and the user must know about now: a secret or
  private detail let out (a token in a log, a private detail in a commit), data lost beyond repair (an `rm`, a force
  push, a dropped table, a file overwritten without a copy), or an outward action taken by mistake (a post, a mail, a
  push to the wrong place). The kind was called `leak` before (Persistence, section 3).
  Free-form with expandable detail. It stays until the user acknowledges it; agents can't remove it (section 4).
- **status**: an update that the agent overwrites in place with `pin_update` (a test run, a worker reporting in).
  Finished status pins may stay: the board lists them newest update first in a section of their own, where older ones
  scroll out of view. The agent removes one that turned out wrong; the user may dismiss it. A status pin asks
  nothing, so a dismiss takes it off the board at once: nothing is queued, nothing is sent and there is nothing to
  take back. A later `pin_update` of it pins it again as a fresh status (section 4), so an agent that keeps a status
  up to date goes on without noticing.
- **approval**: an exact change waiting on a go, with what it changes attached. One pin holds one topical change:
  unrelated changes get a pin each, and one change stays in one pin however many hunks or files it spans. Attachments:
  `{"name": "…", "type": "diff" | "text" | "image", …}`, `name` at most 80. `diff` and `text` carry `content`
  (at most 32,000 characters). `image` carries `path`, the absolute path of a PNG, JPEG, WebP or GIF file of at
  most 5 MB that the core reads when the pin is written and keeps with the board (section 3). In Board JSON an image
  has `size` (bytes) in place of `path`; the board gets it from
  `GET /api/boards/{board}/attachments/{pin}/{n}`, `n` the attachment index from 0. Only the images of the current
  revision are kept: an image in `previous` has its `size` but can't be fetched.
- **task**: something only the user can do (rebuild, relaunch, push from the host, run a command on the host). The
  answer is "done", maybe with pasted output.
- **question**: a question a worker sent to the orchestrator, relayed on the board of the orchestrator. `source` names
  the worker. The answer goes to the board owner like any other; the owner routes it back to the worker.

## 3. Boards

One board per session. A board belongs to one agent at a time, the owner; an agent owns at most one board.

Board JSON, as `GET /api/boards/{board}` serves it and as the core stores it
([fixtures/board.json](fixtures/board.json) has one pin of every kind):

```json
{
  "id": "b-7k2m9q",
  "owner": "7e197f63-2c1a-4f7e-9d61-0f3b2a8c4d55",
  "name": "pinboard orchestrator",
  "createdAt": "2026-12-01T19:02:11Z",
  "updatedAt": "2026-12-01T19:40:57Z",
  "flushedAt": "2026-12-01T19:30:12Z",
  "lastPin": 8,
  "pins": [{ "id": "p1", "kind": "decision", "summary": "…", "…": "…" }]
}
```

- `id`: `b-` and six random characters from `[0-9a-z]`, chosen by the core.
- `owner`: the agent ID of the owner; left out while nobody owns the board.
- `name`: optional, at most 60 characters: the session title of the owner, which the host bridge sets (section 7)
  with `PUT /api/boards/{board}/name`. Agents don't name boards.
- `flushedAt`: the time answers last left the queue (a flush or `board_take`); left out before the first.
- `lastPin`: the number of the latest pin ID handed out, so no ID is reused.
- `pins`: in board order, which is also the order of their IDs.
- `dismissed`: the latest 20 status pins the user dismissed, oldest first, kept so that `pin_update` can pin one
  again; left out when empty. The board doesn't show them.

**Creating**: the first pin of an agent without a board creates one, owned by that agent. `board_claim` without a
board ID does the same with no pin.

**Claim**: an agent takes over a board with `board_claim` and the board ID (a session taking over from another
session). The board moves to it whole, with every pin, draft and queued answer. The old owner owns no board from then
on; the next pin of the old owner creates a new board. An agent that already owns a board with pins can't claim another one (tool
error naming the board it owns); an empty board it owns is deleted on a claim, and its answer files (section 4) stay.
The core saves the claimed board first and deletes the empty one after that: a failed save leaves both as they were,
and a core stopped in between deletes the empty board when it starts.

**Transfer**: the owner hands the board to another agent with `board_transfer` and the agent ID. The same rules apply
to the receiving agent as for a claim. The bridge (section 7) and the API (`PUT /api/boards/{board}/owner`) can do
both too.

**Persistence**: one file per board, `boards/<board>.json` in the state directory, holding Board JSON. The state
directory is `%LOCALAPPDATA%\pinboard` on Windows, `~/Library/Application Support/pinboard` on macOS and
`$XDG_STATE_HOME/pinboard` elsewhere (`~/.local/state/pinboard` without that variable), unless `--state` names one. Image attachments sit beside it in `<board>/<pin>.<n>`. The core
writes atomically: a temporary file beside it, synced, renamed over the old one, the directory synced (Windows can't
sync a directory, so there the core skips that). When a write fails the call fails and the board stays as it was, with
its queue. It reads every board on start, so boards and their queues survive a restart of the core. A pin stored with the kind `leak`, the old name of `critical`, loads as `critical` and is
written under the new name with the next change of its board. A pin stored with any other kind the core doesn't
know loads as it is: the user can't answer it, `pin_update` refuses it, and the agent can remove it. Files of large answers that a flush or `board_take` saved
sit in `answers/<board>/` in the state directory (section 4).

One core serves a state directory at a time: a core holds the file `lock` there until its process ends (an advisory
lock on the file on Linux and macOS, a lock on the first byte of the file on Windows), and writes `core.json` there before
it prints `listening` (section 6). Each bridge keeps its core in a subdirectory of the state directory above, the
Paseo bridge in `paseo` and the Claude Code
bridge in `claude-code`: a state directory of its own with its own `boards/`,
`answers/`, `lock` and `core.json`, and the `core.log` of a core started with `--detach`. A core reads no folder of its directory but `boards/` and `answers/`,
so neither core sees the boards of the other, and a core started without `--state` sees those of neither.

Boards stay until one is deleted with `DELETE /api/boards/{board}`; no board offers that now, so it takes a call to the
API by hand. Deleting a board that way deletes its answer files too.

## 4. Answers and the queue

Every interaction with a pin is queued. Nothing reaches the agent until the bridge sends the queue or the
agent takes answers with `board_take`.

**Draft**: what the user typed or picked on a pin and hasn't sent. The board stores it in the core as they type
(debounced), so it survives a reload and shows on every open board: `{"revision": 1, "choice": "a", "text": "…",
"output": "…"}` with the fields that apply to the kind. A pin with `multiple` takes `choices`, a list of
option IDs, in place of `choice`; a pin without it takes `choice` only. `revision` is the revision of the pin they wrote it
against; left out, it is the current revision (the same holds for an answer). Drafts are never sent to the agent.

**Answer**: what the user sent. One per pin; a new one replaces the queued one, and they can take it back before the
flush. `{"revision": 2, "action": "answer", "choice": "a", "text": "…", "output": "…", "at": "<RFC
3339>"}`, `action` one of those the kind allows (section 2). Sending an answer clears the draft and `changed`. An answered pin stays
on the board, shown as queued, until it is sent or the agent takes it.

**Skipping**: a pin without an answer stays as it is through a flush. An unanswered pin is not skipped, it is just
not answered yet.

**Taking answers**: the queue is every answer on the board, in board order. Answers leave it in two ways:

- the bridge sends it (implicit Go): once the owner is idle and the board has had no answer change for
  3 seconds, the bridge calls `POST /api/boards/{board}/flush`, which takes the queue out (large answers saved to files; see below), and sends the `text`
  of the result to the owner as one message (section 7). While the owner runs, answers wait in the core, and the user
  can take each back until it is sent; what queued up meanwhile goes as one message at the next idle. The quiet delay
  leaves a moment to take an answer back. Without
  a bridge nothing is sent; or
- the agent takes the answers it picks with `board_take` (section 5): every answer, those of the pins it names, or
  at most a count of them. `board_read` shows the board and which pins have a queued answer without taking anything.

An answer is handed over once. What an agent took never comes back; only answers of a flush can be put back, with
`unflush`, when the bridge fails to send them. The core keeps the pins of the latest flush in the board file for that (the API leaves them out), so
unflush brings back pins the flush took off the board, in their place. An answer the agent took since, and one of a
pin the agent removed or updated since, stays out.

Taking answers records the time in `flushedAt`. Then each pin goes by the action of the answer:

- `answer`, `approve`, `reject`, `done`, `acknowledge`, `dismiss`: the pin leaves the board. A status pin never gets
  this far: its dismiss takes it off the board when the user sends it, with no answer queued.
- `rephrase`: the pin stays, with `rephrase` set (the `note`, from the `text` of the answer, and the time) until the
  agent updates it.

Flush text, the message the bridge sends the agent: a first line `Pinboard answers (<n>), board <board>:`, then one block per
answer after a blank line: `<pin id> <kind> "<summary>": <action>` (a relayed question adds
` (relayed from <agent>, <name>)` before the colon), then `Option: <label>` when an option was chosen (one such line
per entry of `choices`), the text quoted
with `> ` on every line, `Output:` and the output quoted the same way, and `(answered against revision <n>, now <m>)` when the pin changed after the user wrote it.

**Large answers**: an answer whose `text` and `output`
together come to more than 2,000 characters is large. A flush takes it out like any answer and saves it to its answer
file (below); the pin leaves the board. In the flush text one line stands in place of the first line of its block
and of the quoted text and output; the `Option:` lines and the revision note follow it as in any block. For example:

```
p16 task "Run the tests": done, 12.4 kB of output in ~/.local/state/pinboard/paseo/answers/b-x/p16-r1.txt
```

that is `<pin id> <kind> "<summary>"` (with the relayed note as above), then `: <action>, <size> of <fields> in
<path>`. The size is that of the file (`640 B`, `12.4 kB`), the fields those of `text` and `output` the answer
has (`text and output`). The path lies in the state directory of the core that serves the board, so under
`…/pinboard/paseo/answers/` for a Paseo agent and `…/pinboard/claude-code/answers/` for a session of Claude Code. The answers of the flush carry `file`, `size` and `head` in place of `text` and `output`. When the write fails the answer goes in full.

When the send fails, `unflush` puts the answer back from the pins the flush kept, in full, and deletes its file.

**Answer files**: when a flush or `board_take` takes a large answer, the core writes it to
`answers/<board>/<pin>-r<revision>.txt` in the state directory, on the host the core runs on (the daemon host,
where agents read files), and hands over `file` (the path), `size` (bytes) and `head` (the first 8 lines, at most 600
characters) in place of `text` and `output`. The file is plain text with a section per field, `Text:` and
`Output:`, each followed by its content, a blank line between them. When the write fails the
answer comes in full. `board_take` with `inline: true` hands
large answers over in full and writes nothing, for agents that can't read that host. `pin_remove` hands over a large
answer in full. The agent may delete answer files whenever it no longer needs them, with a plain `rm`; `board_read`
lists those still on disk.

**Rephrase**: The user can ask for a clearer wording of a pin, with an optional note. The request
queues like any answer. The agent gets it in the answers message or with `board_take` and calls `pin_update` with the new wording. The pin lands in
place, keeps the same ID, gets `changed: true`, and keeps the wording before in `previous`. The board highlights it until
the user has seen it (`POST /api/boards/{board}/pins/{pin}/seen`, sent when the pin was in view while the window had
focus, or when they answer it). A new pin is reported seen the same way, through its `unseen` flag, without a highlight.

A draft whose `revision` is older than the pin is kept, marked on the board as written against the earlier wording,
with a way to see that wording (`previous`). The same goes for a queued answer the agent updated the pin under: it
stays queued, marked, and the flush text says so.

`pin_update` of a status pin bumps the revision and never sets `changed`: overwriting is what status pins are for.
On a status pin the user dismissed, it pins the pin again with its content and the update: same ID, back in its
place by ID, `createdAt` set to now, no `previous`. The result carries `repinned`. Refusing would make every agent
that keeps a status up to date handle an error for something the user did on purpose, and the user can dismiss it
again.
Every other update sets it, asked for or not. An update clears `rephrase`, and drops the `choice` of a draft when that
option is gone. The same goes for each of the `choices`, and for those past a lowered `maxChoices`; an update that
turns `multiple` on or off drops `choice` or `choices` from the draft. `maxChoices: null` in an update takes the limit
off, and so does `multiple: false`; an update that leaves fewer options than the limit is refused unless it gives a
lower `maxChoices` or `null` too.

**Retracting**: the agent removes pins that went stale or that later answers made moot with
`pin_remove`. A pin with a queued answer can be removed too; the tool result hands over that answer, so nothing
the user wrote is lost. Drafts on a removed pin are dropped.

**Critical pins**: only the user removes a critical pin, by acknowledging it. `pin_remove` and `pin_update` on a
critical pin are tool errors.

## 5. MCP server

The core serves an MCP server at `POST /mcp?agent=<agent ID>` on the address of the core. Transport: streamable HTTP,
stateless; every request gets one JSON body back, notifications and responses `202 Accepted`; `GET /mcp` is `405`.
Protocol versions: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, answering `initialize` with
the client version when it is one of these, else the newest.

`?agent=` names the calling agent: the host bridge puts it in the URL (Paseo: the agent ID). The core finds the board
of the caller by it. A call without `?agent=`, or with an agent ID of more than 200 characters or with a line break in
it, is a tool error for every tool.

The caps of section 2 are in the tool input schemas (`maxLength`, `maxItems`), so the client refuses a long text
before it reaches the core; the core checks them again and answers a breach as a tool error naming the field and the
cap. Answers come as `structuredContent` and as the same JSON in a text block. Mistakes of the agent (an unknown pin,
a field the kind doesn't take, a cap, a critical pin to remove) are tool results with `isError: true` and change nothing;
unknown tools and methods are JSON-RPC errors.

### Tools

Every pin tool takes the common fields `summary` (required), `detail`, `links` and `name` (who pins, at most 60, for
`from.name`) besides the fields of the kind.

| Tool | Arguments | Answer |
|---|---|---|
| `pin_decision` | common; `options`, `multiple`, `maxChoices`, `badge` | `board`, `pin` (the new pin ID) |
| `pin_critical` | common | as above |
| `pin_status` | common | as above |
| `pin_approval` | common; `attachments` | as above |
| `pin_task` | common; `command`, `paste`, `warning` | as above |
| `pin_question` | common; `options`, `multiple`, `maxChoices`, `badge`; `source` (required) | as above |
| `pin_update` | `pin`; any content field of the kind of that pin (`summary`, `detail`, `links` and the kind fields; each given field replaces the old one whole) | `pin`, `revision`; `stale`: `true` when a draft or queued answer now refers to an older revision; `repinned`: a note, when the pin was a status the user dismissed and is on the board again |
| `pin_remove` | `pins`: pin IDs; optional `reason` (at most 160, shown to nobody, kept for the log of the core) | `removed`: the IDs; `answers`: the queued answers of removed pins, as in `board_take`; `missing`: IDs not on the board; left out when empty. A status pin the user dismissed counts as removed, and `pin_update` can't bring it back after that |
| `board_read` | none | read only: `board`, `name`; `pins`: each `id`, `kind`, `summary`, `revision`, and `badge`, `queued: true`, `draft: true` or `rephrase` where they apply; `queued`: the number of queued answers; `files`: the answer files of the board still on disk, each `pin`, `revision`, `path`, `size`, left out when none. Without a board: `board: null` and no pins |
| `board_take` | optional `pins`: pin IDs; optional `count`: at most that many, 0 for no limit; optional `inline`: large answers in full instead of in a file | takes those answers out of the queue, in board order, all of them without arguments (section 4): `board`; `answers`: each `pin`, `kind`, `summary`, `action`, `revision` (of the answer), `pinRevision`, and `choice`, `label` (of the option), `choices` and `labels` (for a pin with `multiple`), `text`, `output`, `source` where they apply, and for a large answer `file`, `size`, `head` in place of `text` and `output` (section 4); `left`: answers still queued; `missing`: given pins without a queued answer, left out when none. Without a board: `board: null`, no answers |
| `board_claim` | optional `board` | `board`, `name`, `pins` (a count), `from` (the previous owner, left out when none). Without `board`: creates the board of the caller |
| `board_transfer` | `agent`: the agent ID to hand the board to | `board`, `owner` |

### Guidance

How agents use the board lives with the server, in the server instructions (`initialize`) and in the tool
descriptions. Claude Code cuts both at 4,096 characters, so the instructions stay under 3,072
characters and every description under 3,840, checked by a test.

The server instructions cover:

- What the board is: the place for what needs the user, in view while other output scrolls past. Whoever enabled the
  server wants asks there, so the instructions state it as a rule: every ask of the user (decisions, approvals, tasks
  only they can do, relayed worker questions, critical incidents) goes on the board, never only in chat. In chat at most a one-line
  pointer to the pin by its ID ("on the board as p12"), without the question or its options; the host shows the
  board, so there is no board link. A turn that would end on questions ends with pins. Long
  work gets a status pin. Chat keeps explanations and results.
- One board per session; a session taking over from another claims the board of that session first (`board_claim`).
- Keep the board clean: retract what went stale or got answered some other way, overwrite a status pin instead of
  adding another on the same subject, never leave an ask that no longer needs the user. Finished status pins may stay.
- Answers arrive as one message once the agent is idle (the bridge sends them), or with `board_take`; `board_read` shows which pins have a queued answer.
  When the user types "go pinboard" in the chat, the agent takes every queued answer with `board_take`. Read the board
  before asking again. An unanswered pin is not a "no".
- A rephrase request means `pin_update` with clearer wording on the same pin.
- Be short: the caps are hard, the summary fits on a card, the rest goes in `detail`.
- Links and attachments are how a pin points at output, artifacts and files: links on any pin, attachments on an
  approval.
- Which tool description holds what: each `pin_*` tool says when to use that kind and gives one example.

## 6. HTTP API and the board

The core listens on `127.0.0.1` with a port it picks, or the one given with `--listen <addr>` (a port that is taken
is tried again for 5 seconds, then the core exits naming it). With port 0, the default, it takes the port `core.json`
of the state directory names when that port is free, so a directory keeps its URL from one core to the next, and a free
port otherwise. It prints
`listening <url>` as the first line on stdout, so a bridge that starts it can read the URL. Command line:
`pinboard serve [--listen <addr>] [--state <dir>] [--detach]`, `--state` replacing the state directory of section 3;
`pinboard stop [--state <dir>]`, which posts `/api/exit` with the `id` of `core.json` to the core that serves the directory by
`core.json`, prints what it stopped and exits 0, or exits 1 with `pinboard: no core serves <dir>` (a core of a build
before the IDs, with no `id` in `core.json` or in health and the directory as `state` in health, gets the `version`
of health in place of the `id`); `pinboard --version`, which prints the version of the
build. The usage text is parsed as docopt: a command line it doesn't
allow exits 2 with the usage text on stderr, `--help` exits 0 with it on stdout.
`--detach` runs the
core as a process of its own that outlives the caller (a new session; on Windows, no console and a process group of
its own), its output appended to `core.log` in the state directory; the caller prints the core's `listening` line and
exits 0 once the core listens, or exits 1 with the end of the log when the core exits first. A busy port is tried
again for 5 seconds on Windows too.

A core takes the lock of the state directory (section 3) before it listens and reads the boards. While another
process holds the lock it tries again for 5 seconds, which a core that exits needs to answer its requests, and
exits 1 with `pinboard: <dir> is served by the core at <url> (pid <n>, version <version>)` as soon as the core of
`core.json` answers, or after the 5 seconds with `pinboard: <dir> is locked by another core, which doesn't answer`,
followed by `; core.json names <url> (pid <n>)` when the file has a URL (the PID when it has one).
`core.json` in the state directory holds
`{"url": "http://127.0.0.1:<port>", "pid": <n>, "version": "<version of the build>", "id": "<ID of the core>"}` of the core that serves the
directory or served it last: the core writes it once it listens (a temporary file, renamed) and never removes it.
The `id` is random and new with every start of a core. The `url` of a core that listens on a wildcard address names
the loopback address of that family (`127.0.0.1` or `[::1]`).
A core serves the directory only while `GET <url>/api/health` answers `200` with the name `pinboard` and the `id`
of `core.json`; a reader gives that request 2 seconds, compares no paths, and takes a `core.json` without `id` to
have no core. The `pid` is for messages.

A session that has its board from a bridge carries `PINBOARD_URL` in its environment, set by that bridge: the base
URL of the core without a trailing slash, `http://127.0.0.1:<port>` for a core the bridge started.
`GET $PINBOARD_URL/api/health` answers `200` with `{"name": "pinboard", …}` while that core runs, so a script takes
the session to have a board when the variable is set and that request succeeds. A process the session starts inherits
the variable. The port is the default of the host (48790 for Paseo, 48791 for Claude Code) unless the settings of
the plugin name another, so a script reads the variable and assumes no port. When the URL changes, the bridge sets
the variable anew: the Claude Code bridge at session start and whenever it finds its core at another URL, for the
commands started after that (a session managed by an organisation may refuse the variable); the Paseo bridge when an
agent opens, and after the plugin started again Paseo reopens each session whose value changed, before its next idle
prompt.

`GET /` and every other path outside the table below answer `404`.

Any request with an `Origin` header other than `http://127.0.0.1`, `http://localhost` or `http://[::1]` (any port)
is refused with `403`, and so is any request whose `Host` header is a name other than `localhost` or the host given
with `--listen` (an IP address passes, with any port). The bridges send no `Origin` and reach the core by address, so
this only keeps a web page in a browser on the same machine from reading the core or writing to it (DNS rebinding,
cross-site requests). A core that listens on an address other than loopback says so in one line on stderr at start.

| Method and path | Answer |
|---|---|
| `GET /api/health` | `200` with `{"name": "pinboard", "version": "<version of the build>", "state": "<state directory, absolute>", "id": "<ID of the core>"}` while the core runs; for probes that ask whether a core holds the port, which version it is, where the boards are kept and whether it is the core of a `core.json` |
| `POST /api/exit` | `{"version": "<version>"}`, `{"id": "<ID>"}`, both in one object, or no body. `409` with the JSON of `/api/health` when the version or the ID is another than that of the core, or the object names neither (`{}`); the core runs on. `400` for a body that is no JSON object or has another field. Otherwise `202` with that JSON, and the core exits with code 0: it stops listening at once, ends the event streams, answers the requests it already has for up to 3 seconds and logs one line. Every write that got an answer is in the state directory. `403` unless the caller connects from a loopback address |
| `GET /api/boards` | `{"boards": [{"id", "owner", "name", "pins", "queued", "unseen", "updatedAt", "answeredAt"}]}`: every board, newest update first; `pins` and `queued` counts; `unseen` the count of pins without a queued answer that are `changed` or `unseen`; `answeredAt` the time of the newest queued answer, left out while none is queued |
| `GET /api/boards/{board}` | Board JSON; `404` for an unknown board |
| `DELETE /api/boards/{board}` | deletes the board with the board file and attachments; `204` |
| `PUT /api/boards/{board}/owner` | `{"agent": "<agent ID>"}`: claim or transfer (section 3); `{"agent": null}` leaves it without an owner; `200` and Board JSON, `409` when that agent owns another board with pins |
| `PUT /api/boards/{board}/name` | `{"name": "<name>"}`: names the board, one line of at most 60 characters; `{"name": null}` or `""` takes the name off; `200` and Board JSON |
| `PUT /api/boards/{board}/pins/{pin}/draft` | a draft (section 4); `204`. `400` for fields the kind doesn't take or a cap |
| `DELETE /api/boards/{board}/pins/{pin}/draft` | drops the draft; `204` |
| `PUT /api/boards/{board}/pins/{pin}/answer` | an answer without `at` (section 4); queues it, replacing a queued one, and clears the draft; `204`. `400` for an action the kind doesn't take, a choice that isn't an option, `choice` on a pin with `multiple` or `choices` on one without, more choices than `maxChoices`, or a cap |
| `DELETE /api/boards/{board}/pins/{pin}/answer` | takes the queued answer back and makes it the draft again; `204` |
| `POST /api/boards/{board}/pins/{pin}/seen` | clears `changed` and `unseen`; `204` |
| `GET /api/boards/{board}/attachments/{pin}/{n}` | the image of that attachment, with the matching content type |
| `POST /api/boards/{board}/flush` | takes the queue out (section 4): `{"text": "…", "answers": [<as in board_take>]}`, a large answer saved to its file with `file`, `size` and `head`; `answers` empty and `text` empty when nothing was queued |
| `POST /api/boards/{board}/unflush` | `{"answers": [<as flush gave them>]}`: puts answers of the latest flush back after a send failed, bringing back pins the flush took off, for pins without a newer answer that the agent hasn't taken from, removed or updated since, and deletes the files the flush saved for them; `{"restored": <n>}` |
| `GET /api/events` | server-sent events: `event: board` with `{"id": "<board>"}` after every change to that board; `event: boards` with an empty data line after a board was created, deleted, renamed or changed owner. A client that fell behind gets `event: boards` and refetches what it shows |
| `POST /mcp` | the MCP server (section 5) |

Pins with an unknown board or pin answer `404`. A write that changes a board sends `event: board`, including the
writes of the writer itself. Error answers carry `{"error": "<message>"}`.

### The board

How a host draws a board: the native board of the Paseo bridge follows this closely, the Claude Code pane as far as
its elements go. The rules without a UI are in `shared/board/` (`types.ts`, `logic.ts`, `pin-ui.ts`).

The board fills its panel: a header with the board name and the counts (waiting, queued), then three regions that
each scroll on their own. The header has no Go: a queued answer goes to the agent when it is idle (section 4).

- Important, at the top, without a heading: the critical pins. It takes no space while there are none and at most part of the
  panel while there are.
- The middle region, most of the space: decisions, questions, approvals, tasks, in board order.
- Status, at the bottom: status pins, newest update first, so older ones scroll out of view. It stays on the board,
  empty or not, for now, as tall as its pins and at most part of the panel. Clear all on its top border dismisses
  every status pin. A dismissed status pin disappears at once.

Pins are compact, about as dense as a terse numbered list in a chat. A pin shows no kind label, pin ID or session
name (the board header names the session); the coloured left edge tells the kind. Its first line is the summary, with
a lead-in before a colon in bold, then the relative age (`now`, `5m`, `3h`, `2d`, then the date), and on the right the
actions of the kind as small icon buttons with tooltips and accessible names, always in this order from left to right:
the check (send, done or approve), reply, rephrase (a speech bubble with a circular arrow), then dismiss, or reject
in its place on an approval. A critical pin has one dismiss button (the `acknowledge` action), plus a reply icon that opens the optional note, which goes
with the dismiss. An approval and a task have a reply icon as well, and no note icon: it sends the
text alone, and opens the field while it is empty.

A small row below holds links,
where a relayed question came from, and toggles for the detail, attachments and earlier wording, all folded. The last
toggle on that row takes the rest of the line as the click area. In front of the summary sit small markers: the
badge the agent set on a decision or question (`blocker`, `default`, `later`), reworded, and written
against an earlier wording. A badge changes nothing about where the pin sits.

Options are buttons. A click on one queues it as the answer at once, with any typed text; a click on the queued option
takes it back, a click on another replaces it. Typed text is one more option: a one-line field that grows as the user
types. Every text field takes the same keys: Shift+Enter starts a new line, Enter or
Ctrl+Enter sends the action of the kind. Every icon action carries the typed text too. On a
decision or question the check icon sends the typed text; with nothing typed it moves the focus to the field.
Enter is only a shortcut: every action it sends has its icon, whose tooltip names the shortcut, and no
placeholder points at it. There is no row of buttons under a pin.

On a pin with `multiple` the options are checkboxes, and a tick queues nothing: the ticked set is the draft, saved to
the core like any draft, so it survives a reload. A check icon in the icon row, with the tooltip
"Send", queues the ticked set with any typed text; Enter in the text field does the same. With nothing ticked or typed
the icon moves the focus to the field. Unticking everything leaves an empty draft. Once `maxChoices` are ticked the
others are disabled. A queued pin shows its set ticked; a tick on it takes the answer back and makes the changed set
the draft.

A queued answer stays on the pin, shown as queued: the pin dimmed, the chosen option marked, its fields kept and
read-only with what was sent, and in place of the action icons the action when it isn't an answer (Dismissed,
Approved, Done…) and a take-back icon. A queued pin keeps its height, so nothing below it moves.

A queued pin stays until it is delivered or the agent takes it. A pin that leaves the board (delivered, taken or
removed) stays where it was, faded and inert, until the page has had no pointer movement, click, key, scroll or focus
change for 2 seconds; then every pin waiting to go goes at once. Pins below never move under the pointer, so a click
meant for one pin can't land on the next.

Editing a draft makes it current: the board saves it with the
revision of the pin as shown, so the mark "written against an earlier wording" stays only on a draft the user hasn't
touched since the update.

## 7. Paseo bridge

The bridge is a Paseo plugin in `paseo/`.

- **Core**: starts `pinboard serve` on the daemon machine on first use (the binary set in the plugin settings; else,
  in the Nix package, the core of that package; in a Git install, the core of the release it was installed from,
  downloaded once into the cache, where an install from a commit no release made fails and names the stable branch;
  in the dev plugin, the core built from the checkout), with `--state`: the directory the setting State
  names, else `paseo` in the state directory of section 3, which the plugin finds by the same rules. It reads `listening <url>`, and stops it with the plugin, waiting up to 5 seconds until its process is gone and killing it then. The
  core listens on a fixed port, `--listen 127.0.0.1:48790` by default, the same for the packaged and the dev plugin,
  so the MCP URL an open agent holds keeps working across restarts of the core, plugin reloads and the switch between
  the two. The setting Port changes it; `0` is a free port, where the core takes the port of `core.json` first
  (section 6). The core listens on loopback only. When another program holds the port, the core doesn't start and the
  error says so. A core of 0.2.x on the port (its health is a bare `204` and `GET /api/boards` lists boards) is named
  as such: an older Paseo plugin or an older Claude Code plugin started it and starts it again while that plugin runs, and the
  error gives the command that ends the program listening on the port. A start that fails on the lock of the state directory (section 6) says that another core serves it; the first
  start after the plugin loaded, and the next start on a state directory whose core the plugin stopped, first ask the
  core of `core.json` to exit, by its ID, and start once more, since that core is one a killed daemon or a Binary
  script left behind. A core on a directory the plugin stopped no core on stays, as after a change of the setting
  State. A failed start stands for 10 seconds: a use in that time fails with the same error and starts no core; a
  change of the settings the core starts with drops it.
  The setting Core URL points the plugin at a core that runs elsewhere (a `pinboard serve` started by hand) instead:
  API and MCP server both come from there, and the plugin neither starts nor stops it. Before the plugin follows such
  a core, `GET <Core URL>/api/health` has 2 seconds to answer `200` with the name `pinboard`; else every use fails
  with `Core URL <url> is no pinboard core`.
- **Dev plugin**: the same `paseo/` installed from a checkout under another ID (`pinboard-dev`), with the packaged
  plugin switched off. Paseo tells a plugin neither its
  directory nor its ID, so the plugin knows it runs from a checkout because `server/packaged.ts` says so (the Nix
  package replaces that file), and finds the checkout in the daemon config (`$PASEO_HOME/config.json`): the one enabled
  directory plugin whose manifest ID is `pinboard` and whose parent holds the Go module of the core. The setting
  Checkout names it instead. The dev core runs in the checkout with `serve`, on the same state directory: the Binary setting when set, else the core built from the checkout
  inside `nix develop`. A reload of the plugin restarts it, with the Go code as it is then. One state directory
  takes one core (section 3), so with both plugins enabled one of them has no core: the one that loaded last takes it, and the start of the other fails.
- **MCP**: in `agent.open.before` adds the MCP server `pinboard` at `<core>/mcp?agent=<agent ID>` to every
  interactive agent on every launch, and `PINBOARD_URL` (section 6) to its environment, neither stored with the
  agent.
- **Boards**: the plugin server follows `GET /api/boards` and refetches it after `event: board` and `event: boards`.
  Pills and panels go by the owners in that list, so they work whether or not a label could be written.
- **Ownership label**: mirrors the owner of each board as the agent label `pinboard.board` with the board ID,
  set on the owner and emptied on an agent that owns no board (an empty value means no board: the CLI can't remove a
  label). The plugin SDK (0.18) has no way to write labels, so the bridge runs
  `paseo agent update <agent> --label pinboard.board=<board>` (the CLI from the plugin settings, else the CLI
  of the Paseo app the daemon runs from: `$PASEO_CLI`, which the app sets, then `packages/cli/bin/paseo` in the app
  tree above the plugin process; else `paseo` on `PATH`). After a failed write, label writes wait 5 seconds, doubling
  up to 5 minutes, with one log line per step; a write that works resets the wait. A label set by hand to a new value is a transfer: the bridge
  passes it on with `PUT /api/boards/{board}/owner`, and sets the label back when the core refuses. Labels found when
  the bridge starts are not transfers: there the core wins.
- **Board name**: the bridge names each board after the session that owns it: the `title` of the owner agent, made
  one line and cut to 60 characters with an ellipsis, put with `PUT /api/boards/{board}/name` whenever the title or
  the owner changes. A board without an owner, or whose owner has no title yet, keeps its name. Failed writes back
  off as label writes do.
- **Pill**: a composer pill labelled "Pinboard" on every agent that owns a board, without counts. While the board has something
  unseen (`unseen` above 0 in the board list: a new pin or a highlighted update) the pin icon of the pill carries a
  small dot in the accent colour. The SDK pill (0.18) has no badge, so the dot is drawn by a component
  icon (`client/pill-icon.tsx`). A press opens the agent panel `board`, which shows the board of that agent.
- **Native board**: the agent panel draws the board with React Native components, so it works in every Paseo client
  (desktop, web, iOS, Android; on the daemon host or remote). SDK 0.18 has no web view and no plugin HTTP routes,
  so board and answers go through the plugin server. The subscription `board.watch`
  (input: the agent ID) sends the board the agent owns, whole as Board JSON, or null while it owns none: the plugin
  server finds it by owner in the board list, fetches `GET /api/boards/{board}` when the list moves it or
  `event: board` names it, and sends it when it changed. The RPCs `pin.draft`, `pin.answer` (null takes the answer
  back; `seen` reports the pin seen too), `pin.seen` and `pin.attachment` (an image as its content type and base64)
  call the matching API of section 6. The board looks and acts as section 6 (The board) says, with the rules of
  `shared/board/` (`types.ts`, `logic.ts`, `pin-ui.ts`), of which the plugin keeps a generated copy in
  `paseo/shared/board/` (Paseo compiles only files inside the plugin; a test fails while the copy is behind). The critical region folds on a press of its
  heading. Enter sends from a field only where a client has a keyboard with Shift (Paseo on desktop and in a browser);
  on a phone the icons send. The tooltips of the icons show only on desktop and in a browser, as the title of each icon:
  React Native has no tooltip, so a phone shows none. An image attachment that can't be drawn says so in one line.
- **Delivery** (implicit Go): the bridge follows the status of every agent (the agent list of the
  daemon) and the boards. A board with queued answers goes to its owner when the owner is `idle` and the board has had
  no answer change for 3 seconds: the newest `answeredAt` of the board list, or a change of `queued` (a take-back)
  the bridge saw, whichever is later. It then reads the owner (`GET /api/boards/{board}`; a board without an owner is
  not flushed, nor one whose owner left idle meanwhile), calls `POST /api/boards/{board}/flush` and sends the `text`
  to the owner with `agents.ref(owner).send(text)`. When the send fails it posts the answers back with `POST /api/boards/{board}/unflush` and tries again after 30 seconds or when the status of the owner changes. An unflush
  that fails is tried again every 30 seconds, and the board is not flushed until it worked or the core turned it
  down with a 4xx (the board is gone, for one), which drops those answers. After a retried unflush the board waits
  3 quiet seconds again. One
  send per board at a time; after a send the owner counts as busy until its status leaves `idle` (or 10 s
  passed), so a later answer can't reach it mid-turn. Agents in any other status (`running`, `initializing`,
  `error`, `closed`) and archived ones get nothing until they are idle.
- **Links and sessions**: the `source` of a relayed question opens that agent. A link: a `transcript` or `message`
  target that names an agent of the host opens that agent; a `commit` as `<owner>/<repo>@<sha>` opens on GitHub; a
  `url`, and an `issue` or `commit` given as an http(s) URL, open outside. Every other target goes to the clipboard,
  with a toast naming it: the plugin SDK (0.18) has no call that opens a file of the host in the file panel.

## Open points

Choices made here that the design, the findings and the decisions leave open. Each is the simplest thing that
works; correct any of them.

1. Caps: summary 160 characters, detail 4,000 (markdown), up to 6 options, up to 10 links, up to 5 attachments
   (text 32,000 characters, images 5 MB by file path), answer text 4,000, pasted output 16,000.
2. Decisions and relayed questions take one option or typed text or both; several options only when the agent sets
   `multiple`.
3. Attachments only on approvals. Tasks carry a command, decisions options; any pin can link.
4. One MCP tool per kind (`pin_decision` … `pin_question`), so each schema carries the caps and fields of one kind.
5. Answered pins stay on the board, shown as queued and revocable, until sent or taken with `board_take`; then they leave. A status pin
   the user dismisses leaves at once, with nothing queued. Status pins the agent leaves stay, with no limit on how many.
6. Drafts live in the core (so a reload and a second board keep them), never in a client alone.
7. A relayed answer goes to the owner of the board (the orchestrator), which routes it back to the worker; the
   bridge doesn't deliver to the worker directly.
8. The core holds board ownership; the Paseo label `pinboard.board` mirrors it and a relabel by hand is
   passed on as a transfer.
9. Boards stay until deleted through the API; nothing expires by itself, and no board offers deletion now.
10. Every `pin_update` of a non-status pin highlights it, asked for by a rephrase or not.
11. Removing a pin with a queued answer hands the answer to the agent in the `pin_remove` result.
12. The queue goes through the bridge as one Paseo message, only to an idle agent and after 3 quiet seconds on the
    board; a failed send puts the answers back in the queue. Mid-turn delivery (steering) is left out.
13. The Origin check covers every request, reads included, next to a check of the `Host` header.
14. Link targets for `message` and `transcript` are whatever ID the harness uses; the host decides whether it can
    open them.
15. Text caps count characters; images count bytes. Link targets and `source.transcript`
    are at most 500 characters, agent IDs at most 200 (both set by the core). IDs, names, labels, link targets and
    the reason of a `pin_remove` are one line each: a line break in one is refused.
16. Image attachments are read from an absolute path; only the images of the current revision are kept.
17. The pins of the latest flush, kept for `unflush`, are in the board file under `flushed` until the next flush
    replaces them, so an unflush after a restart of the core works as without one. A bridge that goes away between a
    flush and its send unflushes nothing.
18. An edited draft takes the current revision; only an untouched draft keeps the mark of an earlier wording.
19. The board label is written through the paseo CLI, since the plugin SDK has no label write; without the CLI on the
    daemon the label stays as it is, and pills and panels still work from the board list of the core. Labels can't be
    removed through the CLI, so "no board" is an empty value.
20. A host copies a link target it can't open (`file`, an issue ID, a transcript path) to the clipboard.
21. The pill shows no counts; the board header has them.
22. The quiet delay is a constant of the bridge (3 seconds), measured from `answeredAt` in the board list and from the
    changes of `queued` the bridge sees.
23. The dev plugin finds its checkout in the daemon config, since Paseo gives a plugin no directory; the Checkout
    setting overrides that when several checkouts are installed.
24. An answer is large above 2,000 characters of `text` and `output` together, a constant of the core
    (`LargeAnswer`). The notice gives the size in bytes.
25. Answer files stay until the agent deletes them or the board is deleted through the API; nothing expires them for
    now. Those of an emptied board that a claim deleted stay at their paths, and no `board_read` lists them.
