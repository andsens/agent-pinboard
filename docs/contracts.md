# Contracts

The interfaces between the parts of Pinboard. Each part is built and tested against these, and against the
fixture, without waiting for another part. A change here is a change for every part: say so in the commit message.

## 1. Parts

- **board library** (`board/`, TypeScript): the pin model, the rules, the store that keeps each board in a file,
  the tools agents pin through and the texts that tell agents how to use them. It has no process of its own and
  no network. Each plugin carries a generated copy of it (`scripts/sync-board.mjs`).
- **shared board rules** (`shared/board/`): what each kind lets the user do, what counts as queued, and the labels a
  board shows, as TypeScript without a UI (section 6, The board).
- **hosts**: the Paseo plugin (`paseo/`) and the Claude Code plugin (`claude-code/`). Each keeps its boards with
  the library in a state directory of its own (section 3), gives agents the tools (section 5), draws the board
  natively (the Paseo board panel, the Claude Code pane), and sends queued answers to the agent once it is idle
  (section 7).
- **agents**: pin, update and retract pins, and read answers, through the tools.

```
agents ──tools──▶ host plugin ──▶ board library ──▶ state directory
                      │  ▲
   answers message ◀──┘  └── the user, on the board the plugin draws
```

Data flow, in short: an agent pins something on the board of the session it runs in. The user answers pins on the
board in any order; each answer is queued on the board. The queue goes to the agent in one of two ways: once the
agent is idle and the board has been quiet for a moment, the host takes the queue out and sends it to the agent as
one message; or the agent takes the answers it picks with a tool. Answered pins then leave the board.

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
| `from` | object | who pinned it: `agent` (the ID of the calling agent, which the host gives, section 7) and optional `name` (at most 60) |
| `createdAt`, `updatedAt` | string | RFC 3339 |
| `revision` | number | 1 when pinned, one more after every `pin_update` |
| `previous` | object | after an update: `revision`, `summary`, `detail` and the kind fields as they were before the latest update; left out at revision 1 |
| `changed` | boolean | `true` after an update the board should highlight (section 4) until the board reports it seen; left out when false |
| `unseen` | boolean | `true` on a new pin until the board reports it seen or the user answers it; never on a status pin; left out when false. The board draws nothing for it |
| `draft` | object | optional; what the user has typed or picked and not yet sent (section 4) |
| `answer` | object | optional; the answer queued for the agent (section 4) |
| `rephrase` | object | optional; `note` (text, may be empty) and `at`: the user asked for a rephrase, the agent has it, and the new wording is still to come |

Kind fields are left out when empty, as are the optional common fields.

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
the note on what is unclear). Text caps count characters (code points); images count bytes. IDs, names, labels, link
targets and the reason of a `pin_remove` are one line each: a line break in one is refused.

- **decision**: a question with an answer line right there. A click on an option is the whole answer and queues at
  once, with whatever was typed; typed text alone is one more answer. When the agent sets `multiple`, the user ticks
  any number of options (at most `maxChoices`) and sends them together, with whatever was typed.
  The agent may set a `badge`: `blocker` when its work waits on the answer, `default` when it goes on with
  a default stated in the pin unless the user overrides it, `later` when it needs the answer before a point the pin
  names. A badge marks the pin and keeps it in its place; `pin_update` with `badge: ""` takes it off.
- **critical**: something the agent did that can't be quietly fixed and the user must know about now: a secret or
  private detail let out (a token in a log, a private detail in a commit), data lost beyond repair (an `rm`, a force
  push, a dropped table, a file overwritten without a copy), or an outward action taken by mistake (a post, a mail, a
  push to the wrong place). The kind was called `leak` before (section 3). It stays until the user acknowledges it;
  agents can't remove or update it (section 4).
- **status**: an update that the agent overwrites in place with `pin_update` (a test run, a worker reporting in).
  Finished status pins may stay: the board lists them newest update first in a section of their own, where older ones
  scroll out of view. The agent removes one that turned out wrong; the user may dismiss it. A status pin asks
  nothing, so a dismiss takes it off the board at once: nothing is queued, nothing is sent and there is nothing to
  take back. A later `pin_update` of it pins it again as a fresh status (section 4).
- **approval**: an exact change waiting on a go, with what it changes attached. One pin holds one topical change:
  unrelated changes get a pin each, and one change stays in one pin however many hunks or files it spans. Attachments:
  `{"name": "…", "type": "diff" | "text" | "image", …}`, `name` at most 80. `diff` and `text` carry `content`
  (at most 32,000 characters). `image` carries `path`, the absolute path of a PNG, JPEG, WebP or GIF file of at
  most 5 MB, which the store copies into the state directory when the pin is written (section 3). In Board JSON an
  image has `size` (bytes) in place of `path`; the board gets the image from the host (section 6), by pin and
  attachment index from 0. Only the images of the current revision are kept: an image in `previous` has its `size`
  but can't be fetched.
- **task**: something only the user can do (rebuild, relaunch, push from the host, run a command on the host). The
  answer is "done", maybe with pasted output.
- **question**: a question a worker sent to the orchestrator, relayed on the board of the orchestrator. `source` names
  the worker. The answer goes to the board owner like any other; the owner routes it back to the worker.

## 3. Boards

One board per session. A board belongs to one agent at a time, the owner; an agent owns at most one board.

Board JSON, as the store keeps it and gives it to the host ([fixtures/board.json](fixtures/board.json) has one pin
of every kind):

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

- `id`: `b-` and six random characters from `[0-9a-z]`, chosen by the store.
- `owner`: the agent ID of the owner; left out while nobody owns the board.
- `name`: optional, at most 60 characters: the session title of the owner, which the host sets (section 7). Agents
  don't name boards.
- `flushedAt`: the time answers last left the queue (a flush or `board_take`); left out before the first.
- `lastPin`: the number of the latest pin ID handed out, so no ID is reused.
- `pins`: in board order, which is also the order of their IDs.
- `dismissed`: the latest 20 status pins the user dismissed, oldest first, kept so that `pin_update` can pin one
  again; left out when empty. The board doesn't show them.
- `flushed`: the pins of the latest flush, kept for `unflush` (section 4) until the host confirms the delivery or
  the next flush replaces them. The host gets the board without them.

**Creating**: the first pin of an agent without a board creates one, owned by that agent. `board_claim` without a
board ID does the same with no pin.

**Claim**: an agent takes over a board with `board_claim` and the board ID (a session taking over from another
session). The board moves to it whole, with every pin, draft and queued answer. The old owner owns no board from then
on; its next pin creates a new board. An agent that already owns a board with pins can't claim another one (tool
error naming the board it owns); an empty board it owns is deleted on a claim, and its answer files (section 4)
stay. A board whose latest flush is neither confirmed nor put back is not let go either, though it has no pins: it
holds what `unflush` needs.

**Transfer**: the owner hands the board to another agent with `board_transfer` and the agent ID. The same rules apply
to the receiving agent as for a claim. The host can move a board too (the Paseo label, section 7).

**Deleting**: the store can delete a board with its file, images and answer files. No board offers that to the
user now, and nothing expires.

### State directory

Each host keeps its boards in a state directory of its own: `paseo` and `claude-code` inside the state directory
of pinboard, which is `$XDG_STATE_HOME/pinboard` (`~/.local/state/pinboard` without that variable),
`~/Library/Application Support/pinboard` on macOS and `%LOCALAPPDATA%\pinboard` on Windows. The Paseo plugin takes
another directory from its setting State. Neither host reads the directory of the other.

```
<state>/boards/<board>.json                      Board JSON, indented by two spaces
<state>/boards/<board>/<pin>.<n>.r<revision>     the image of attachment n of a pin, placed at that revision
<state>/answers/<board>/<pin>-r<revision>.txt    a large answer a flush or board_take saved (section 4)
<state>/owners/<hash of the agent>               the board being made or taken for an agent
```

Scratch files are named `.<name>.<milliseconds>-<random>.tmp`, and a scratch file or an `owners/` marker older
than a minute is removed when a store opens. The Claude Code plugin keeps two more things there: `config-dir`, the
Claude Code configuration directory whose sessions share the boards, and `torn/`, where it sets aside a board file
that a cut-off write left unreadable (section 7). Its board files carry a header line with the length and a
checksum in front of the JSON, so a read can prove the text whole; the Paseo plugin writes plain JSON.

What older versions left is read or ignored:

- Boards, answer files and images of the Go core of 0.3.0 and before are read as they are. An image without a
  revision in its name counts as the earliest. A plain JSON board file is rewritten in the frame of the Claude Code
  plugin with its first change there.
- A pin stored with the kind `leak`, the old name of `critical`, loads as `critical` and is written under the new
  name with the next change of its board. A pin of any other kind the store doesn't know loads as it is: the user
  can't answer it, `pin_update` refuses it, and the agent can remove it.
- `core.json`, `core.log` and `lock` of that core stay in the directory and are not used, but for the one check of
  section 7 that no such core still runs.
- Boards of 0.2.x lie in the state directory of pinboard itself, above the two, where no host reads them;
  Updating from 0.2.x in [paseo/README.md](../paseo/README.md) says how to move them.

The way back is not promised: the Go core reads no image the library stored and no framed board file.

### Several processes

The Paseo plugin is one process on its directory. In Claude Code every session runs its own copy of the plugin on
one directory. The store holds for both: it keeps no board in memory and takes no lock, and changes a board with a
write on the condition that the file still has the version it read, starting over when another writer was first.
No update is lost, a pin ID is used once per board, an answer is handed over once, and a refusal changes nothing.
A busy board refuses a call after ten lost tries. What holds, the states in between and what is not promised are
in [board/README.md](../board/README.md).

## 4. Answers and the queue

Every interaction with a pin is queued. Nothing reaches the agent until the host sends the queue or the
agent takes answers with `board_take`.

**Draft**: what the user typed or picked on a pin and hasn't sent. The board stores it as they type (debounced), so
it survives a reload and shows on every open board: `{"revision": 1, "choice": "a", "text": "…", "output": "…"}`
with the fields that apply to the kind. A pin with `multiple` takes `choices`, a list of option IDs, in place of
`choice`; a pin without it takes `choice` only. `revision` is the revision of the pin they wrote it against; left
out, it is the current revision (the same holds for an answer). Drafts are never sent to the agent.

**Answer**: what the user sent. One per pin; a new one replaces the queued one, and they can take it back before the
flush. `{"revision": 2, "action": "answer", "choice": "a", "text": "…", "output": "…", "at": "<RFC 3339>"}`,
`action` one of those the kind allows (section 2). Sending an answer clears the draft and `changed`. An answered pin
stays on the board, shown as queued, until it is sent or the agent takes it.

**Skipping**: a pin without an answer stays as it is through a flush. An unanswered pin is not skipped, it is just
not answered yet.

**Taking answers**: the queue is every answer on the board, in board order. Answers leave it in two ways:

- the host sends it (implicit Go): once the owner is idle and the board has had no answer change for 3 seconds, the
  host flushes the board, which takes the queue out (large answers saved to files; see below), and sends the flush
  text to the owner as one message (section 7). While the owner runs, answers wait on the board, and the user can
  take each back until it is sent; what queued up meanwhile goes as one message at the next idle. The quiet delay
  leaves a moment to take an answer back. When the send went through, the host confirms it (`delivered`); or
- the agent takes the answers it picks with `board_take` (section 5): every answer, those of the pins it names, or
  at most a count of them. `board_read` shows the board and which pins have a queued answer without taking anything.

An answer is handed over once. What an agent took never comes back; only answers of a flush can be put back, with
`unflush`, when the host fails to send them. The board keeps the pins of the latest flush for that (`flushed`,
section 3), so unflush brings back pins the flush took off the board, in their place. An answer the agent took
since, and one of a pin the agent removed or updated since, stays out.

Taking answers records the time in `flushedAt`. Then each pin goes by the action of the answer:

- `answer`, `approve`, `reject`, `done`, `acknowledge`, `dismiss`: the pin leaves the board. A status pin never gets
  this far: its dismiss takes it off the board when the user sends it, with no answer queued.
- `rephrase`: the pin stays, with `rephrase` set (the `note`, from the `text` of the answer, and the time) until the
  agent updates it.

**Flush text**, the message the host sends the agent: a first line `Pinboard answers (<n>), board <board>:`, then one
block per answer after a blank line: `<pin id> <kind> "<summary>": <action>` (a relayed question adds
` (relayed from <agent>, <name>)` before the colon), then `Option: <label>` when an option was chosen (one such line
per entry of `choices`), the text quoted with `> ` on every line, `Output:` and the output quoted the same way, and
`(answered against revision <n>, now <m>)` when the pin changed after the user wrote it.

**Large answers**: an answer whose `text` and `output` together come to more than 2,000 characters is large. A flush
takes it out like any answer and saves it to its answer file (below); the pin leaves the board. In the flush text one
line stands in place of the first line of its block and of the quoted text and output; the `Option:` lines and the
revision note follow it as in any block. For example:

```
p16 task "Run the tests": done, 12.4 kB of output in ~/.local/state/pinboard/paseo/answers/b-x/p16-r1.txt
```

that is `<pin id> <kind> "<summary>"` (with the relayed note as above), then `: <action>, <size> of <fields> in
<path>`. The size is that of the file (`640 B`, `12.4 kB`), the fields those of `text` and `output` the answer has
(`text and output`). The path lies in the state directory of the host that keeps the board. When the write fails the
answer goes in full. When the send fails, `unflush` puts the answer back in full and deletes its file.

**Answer files**: when a flush or `board_take` takes a large answer, the store writes it to
`answers/<board>/<pin>-r<revision>.txt` in the state directory, on the machine the host runs on, and hands over
`file` (the path), `size` (bytes) and `head` (the first 8 lines, at most 600 characters) in place of `text` and
`output`. The file is plain text with a section per field, `Text:` and `Output:`, each followed by its content, a
blank line between them. `board_take` with `inline: true` hands large answers over in full and writes nothing, for
agents that can't read files of that machine. `pin_remove` hands over a large answer in full. The agent may delete
answer files whenever it no longer needs them, with a plain `rm`; `board_read` lists those still on disk. Nothing
else removes them, but the deletion of their board; those of an emptied board that a claim deleted stay at their
paths, and no `board_read` lists them.

**Rephrase**: the user can ask for a clearer wording of a pin, with an optional note. The request queues like any
answer. The agent gets it in the answers message or with `board_take` and calls `pin_update` with the new wording.
The pin lands in place, keeps the same ID, gets `changed: true`, and keeps the wording before in `previous`. The
board highlights it until the user has seen it (the host reports it seen when the pin was in view while the user had
the board in front of them, or when they answer it). A new pin is reported seen the same way, through its `unseen`
flag, without a highlight.

**Stale answers**: a draft whose `revision` is older than the pin is kept, marked on the board as written against
the earlier wording, with a way to see that wording (`previous`). The same goes for a queued answer the agent
updated the pin under: it stays queued, marked, and the flush text says so. `pin_update` then answers
`stale: true`.

`pin_update` of a status pin bumps the revision and never sets `changed`: overwriting is what status pins are for.
On a status pin the user dismissed, it pins the pin again with its content and the update: same ID, back in its
place by ID, `createdAt` set to now, no `previous`. The result carries `repinned`. Every other update sets
`changed`, asked for or not. An update clears `rephrase`, and drops the `choice` of a draft when that option is
gone. The same goes for each of the `choices`, and for those past a lowered `maxChoices`; an update that turns
`multiple` on or off drops `choice` or `choices` from the draft. `maxChoices: null` in an update takes the limit
off, and so does `multiple: false`; an update that leaves fewer options than the limit is refused unless it gives a
lower `maxChoices` or `null` too.

**Retracting**: the agent removes pins that went stale or that later answers made moot with `pin_remove`. A pin with
a queued answer can be removed too; the tool result hands over that answer, so nothing the user wrote is lost.
Drafts on a removed pin are dropped.

**Critical pins**: only the user removes a critical pin, by acknowledging it. `pin_remove` and `pin_update` on a
critical pin are tool errors.

## 5. Tools

Twelve tools, the same in both hosts. The library gives each as a definition (name, description, JSON Schema of
the input) and as a function of the store, the ID of the calling agent and the input. Each host names them its own
way (section 7), and the descriptions and the instructions name every tool with that prefix in front. The caps of
section 2 are in the input schemas (`maxLength`, `maxItems`); the library checks every input again and answers a
breach as a tool error naming the field and the cap. A call without an agent ID, or with one of more than 200
characters or with a line break in it, is a tool error for every tool.

The result is a JSON object, given as text and, in Paseo, as structured content too. A mistake of the agent (an
unknown pin, a field the kind doesn't take, a cap, a critical pin to remove) is an error result `{"error": "…"}`
and changes nothing. A failure of the storage fails the call with its own message.

Every pin tool takes the common fields `summary` (required), `detail`, `links` and `name` (who pins, at most 60, for
`from.name`) besides the fields of the kind.

| Tool | Input | Result |
|---|---|---|
| `pin_decision` | common; `options`, `multiple`, `maxChoices`, `badge` | `board`, `pin` (the new pin ID) |
| `pin_critical` | common | as above |
| `pin_status` | common | as above |
| `pin_approval` | common; `attachments` | as above |
| `pin_task` | common; `command`, `paste`, `warning` | as above |
| `pin_question` | common; `options`, `multiple`, `maxChoices`, `badge`; `source` (required) | as above |
| `pin_update` | `pin`; any content field of the kind of that pin (`summary`, `detail`, `links` and the kind fields; each given field replaces the old one whole) | `pin`, `revision`; `stale`: `true` when a draft or queued answer now refers to an older revision; `repinned`: a note, when the pin was a status the user dismissed and is on the board again |
| `pin_remove` | `pins`: pin IDs; optional `reason` (at most 160, shown to nobody, kept for the log of the plugin) | `removed`: the IDs; `answers`: the queued answers of removed pins, as in `board_take`; `missing`: IDs not on the board; left out when empty. A status pin the user dismissed counts as removed, and `pin_update` can't bring it back after that |
| `board_read` | none | read only: `board`, `name`; `pins`: each `id`, `kind`, `summary`, `revision`, and `badge`, `queued: true`, `draft: true` or `rephrase` where they apply; `queued`: the number of queued answers; `files`: the answer files of the board still on disk, each `pin`, `revision`, `path`, `size`, left out when none. Without a board: `board: null` and no pins |
| `board_take` | optional `pins`: pin IDs; optional `count`: at most that many, 0 for no limit; optional `inline`: large answers in full instead of in a file | takes those answers out of the queue, in board order, all of them without arguments (section 4): `board`; `answers`: each `pin`, `kind`, `summary`, `action`, `revision` (of the answer), `pinRevision`, and `choice`, `label` (of the option), `choices` and `labels` (for a pin with `multiple`), `text`, `output`, `source` where they apply, and for a large answer `file`, `size`, `head` in place of `text` and `output` (section 4); `left`: answers still queued; `missing`: given pins without a queued answer, left out when none. Without a board: `board: null`, no answers |
| `board_claim` | optional `board` | `board`, `name`, `pins` (a count), `from` (the previous owner, left out when none). Without `board`: creates the board of the caller |
| `board_transfer` | `agent`: the agent ID to hand the board to | `board`, `owner` |

A first pin or a claim can take up to about seven seconds on a busy board, and a board that stays busy refuses the
call as busy ([board/README.md](../board/README.md)).

### Guidance

How agents use the board lives in the library: the instructions for a session (`instructions(prefix)`) and the tool
descriptions. The Paseo bridge puts the instructions in the system prompt, the Claude Code bridge hands them over as a
note in the conversation and ships them as a skill (section 7). Claude Code cuts both at 4,096 characters, so the
instructions stay under 3,072 characters without a prefix and every description under 3,840, checked by a test. The
texts speak of Pinboard, the plugin and the host, so they hold in both hosts as they are.

The instructions cover:

- What the board is: the place for what needs the user, in view while other output scrolls past. Whoever enabled the
  plugin wants asks there, so the instructions state it as a rule: every ask of the user (decisions, approvals, tasks
  only they can do, relayed worker questions, critical incidents) goes on the board, never only in chat. In chat at
  most a one-line pointer to the pin by its ID ("on the board as p12"), without the question or its options; the host
  shows the board, so there is no board link. A turn that would end on questions ends with pins. Long work gets a
  status pin. Chat keeps explanations and results.
- One board per session; a session taking over from another claims the board of that session first (`board_claim`).
- Keep the board clean: retract what went stale or got answered some other way, overwrite a status pin instead of
  adding another on the same subject, never leave an ask that no longer needs the user. Finished status pins may stay.
- Answers arrive as one message once the agent is idle (the host sends them), or with `board_take`; `board_read`
  shows which pins have a queued answer. When the user types "go pinboard" in the chat, the agent takes every queued
  answer with `board_take`. Read the board before asking again. An unanswered pin is not a "no".
- Large answers come as files, to grep and delete.
- A rephrase request means `pin_update` with clearer wording on the same pin.
- Be short: the caps are hard, the summary fits on a card, the rest goes in `detail`.
- Links and attachments are how a pin points at output, artifacts and files: links on any pin, attachments on an
  approval.
- Which tool description holds what: each `pin_*` tool says when to use that kind and gives one example.

## 6. The user side and the board

What the user does to a board, through the board the host draws. Each is an operation of the store; a mistake (an
unknown board or pin, an action the kind doesn't take, a cap) is refused and changes nothing.

| Operation | What it does |
|---|---|
| draft | saves a draft (section 4); refused for fields the kind doesn't take or a cap |
| delete draft | drops the draft |
| answer | queues an answer, replacing a queued one, and clears the draft; refused for an action the kind doesn't take, a choice that isn't an option, `choice` on a pin with `multiple` or `choices` on one without, more choices than `maxChoices`, or a cap. A dismiss of a status pin takes it off the board at once |
| take back | takes the queued answer back and makes it the draft again |
| rephrase, dismiss | an answer with that action and the typed text |
| seen | clears `changed` and `unseen` |
| attachment | the image of an attachment, with its content type |

What the host does besides: list the boards (each with `id`, `owner`, `name`, `pins` and `queued` counts,
`unseen`, the count of pins without a queued answer that are `changed` or `unseen`, `updatedAt`, and `answeredAt`,
the time of the newest queued answer; newest update first), get a board, flush, unflush, confirm a delivery, set
the owner (a claim or transfer by the rules of section 3; null leaves the board without one), set the name (one
line of at most 60 characters; null or empty takes it off) and delete.

### The board

How a host draws a board: the native board of the Paseo plugin follows this closely, the Claude Code pane as far as
its elements go. The rules without a UI are in `shared/board/` (`types.ts`, `logic.ts`, `pin-ui.ts`).

The board fills its panel: a header with the board name and the counts (waiting, queued), then three regions that
each scroll on their own. The header has no Go: a queued answer goes to the agent when it is idle (section 4).

- Important, at the top, without a heading: the critical pins. It takes no space while there are none and at most
  part of the panel while there are.
- The middle region, most of the space: decisions, questions, approvals, tasks, in board order.
- Status, at the bottom: status pins, newest update first, so older ones scroll out of view. It stays on the board,
  empty or not, as tall as its pins and at most part of the panel. Clear all on its top border dismisses every status
  pin. A dismissed status pin disappears at once.

Pins are compact, about as dense as a terse numbered list in a chat. A pin shows no kind label, pin ID or session
name (the board header names the session); the coloured left edge tells the kind. Its first line is the summary, with
a lead-in before a colon in bold, then the relative age (`now`, `5m`, `3h`, `2d`, then the date), and on the right the
actions of the kind as small icon buttons with tooltips and accessible names, always in this order from left to right:
the check (send, done or approve), reply, rephrase (a speech bubble with a circular arrow), then dismiss, or reject
in its place on an approval. A critical pin has one dismiss button (the `acknowledge` action), plus a reply icon that
opens the optional note, which goes with the dismiss. An approval and a task have a reply icon as well, and no note
icon: it sends the text alone, and opens the field while it is empty.

A small row below holds links, where a relayed question came from, and toggles for the detail, attachments and
earlier wording, all folded. The last toggle on that row takes the rest of the line as the click area. In front of
the summary sit small markers: the badge the agent set on a decision or question (`blocker`, `default`, `later`),
reworded, and written against an earlier wording. A badge changes nothing about where the pin sits.

Options are buttons. A click on one queues it as the answer at once, with any typed text; a click on the queued option
takes it back, a click on another replaces it. Typed text is one more option: a one-line field that grows as the user
types. Every text field takes the same keys: Shift+Enter starts a new line, Enter or Ctrl+Enter sends the action of
the kind. Every icon action carries the typed text too. On a decision or question the check icon sends the typed
text; with nothing typed it moves the focus to the field. Enter is only a shortcut: every action it sends has its
icon, whose tooltip names the shortcut, and no placeholder points at it. There is no row of buttons under a pin.

On a pin with `multiple` the options are checkboxes, and a tick queues nothing: the ticked set is the draft, saved
like any draft, so it survives a reload. A check icon in the icon row, with the tooltip "Send", queues the ticked set
with any typed text; Enter in the text field does the same. With nothing ticked or typed the icon moves the focus to
the field. Unticking everything leaves an empty draft. Once `maxChoices` are ticked the others are disabled. A queued
pin shows its set ticked; a tick on it takes the answer back and makes the changed set the draft.

A queued answer stays on the pin, shown as queued: the pin dimmed, the chosen option marked, its fields kept and
read-only with what was sent, and in place of the action icons the action when it isn't an answer (Dismissed,
Approved, Done…) and a take-back icon. A queued pin keeps its height, so nothing below it moves.

A queued pin stays until it is delivered or the agent takes it. A pin that leaves the board (delivered, taken or
removed) stays where it was, faded and inert, until the board has had no pointer movement, click, key, scroll or
focus change for 2 seconds; then every pin waiting to go goes at once. Pins below never move under the pointer, so a
click meant for one pin can't land on the next.

Editing a draft makes it current: the board saves it with the revision of the pin as shown, so the mark "written
against an earlier wording" stays only on a draft the user hasn't touched since the update.

## 7. Hosts

Both hosts deliver the same way (section 4: idle owner, 3 quiet seconds, one message, unflush and a new try after
30 seconds when the send fails, `delivered` when it went through), and only the host process that owns a board
delivers it. When answers stay queued all the same, the user types `go pinboard` in the chat and the agent takes
them itself. Both name each board after the session title of its owner, one line, cut to 60 characters; failed
name writes wait 5 seconds, doubling up to 5 minutes.

### Paseo

The plugin in `paseo/`, Paseo 0.18.0 or later; details in [paseo/README.md](../paseo/README.md).

- **Process**: the plugin server opens the store once and keeps it for all agents, the one process on its state
  directory, with the Node storage of the library.
- **Tools**: attached to every interactive agent in `agent.open.before` with `defineAgentTool`, named
  `pinboard_<name>`; providers add their own prefix (`mcp__paseo__pinboard_pin_task` in Claude Code), so the texts
  name the tools by `pinboard_`. The agent ID is the ID of the Paseo agent. An agent whose launch already has an MCP
  server `pinboard` gets none, so it doesn't get a second set of tools and a second board.
- **Rules**: the instructions go in the system prompt (`appendSystemPrompt`) in the same hook.
- **Ownership label**: the owner of each board carries the agent label `pinboard.board` with the board ID, written
  through the paseo CLI since the plugin SDK can't write labels; an empty value means no board. A label set by hand
  is a transfer; labels found at start are not.
- **Panel**: a composer pill "Pinboard" on every agent that owns a board, with a dot while something is unseen,
  opens the agent panel `board`: the board drawn with React Native components, in every Paseo client. Board, drafts,
  answers and images go through the plugin server (`board.watch`, `pin.draft`, `pin.answer`, `pin.seen`,
  `pin.attachment`). Links: an agent of this daemon opens, a URL or GitHub commit opens outside, the rest is copied.
- **Delivery**: `agents.ref(owner).send(text)`, following the agent status of the daemon. After a send the owner
  counts as busy until its status leaves `idle`, or 10 seconds passed.
- **A core left from 0.3.0**: at the first start the plugin asks the core named in `core.json` to exit, by its ID,
  and waits up to 10 seconds for its process to go. While it can't tell the core is gone, the boards stay closed,
  with the reason in the panel and the log.

### Claude Code

The plugin in `claude-code/`, one hooks module, Claude Code 2.1.334 or newer; details in
[claude-code/README.md](../claude-code/README.md).

- **Process**: every session runs its own copy, on one state directory, with a storage over `$.fs` whose writes are
  conditional (`ifVersion`) and whose board files are framed (section 3). A read that does not prove whole is tried
  again; a board file that stays torn and is older than a minute is moved to `torn/<directory>-<name>-<time>` and
  read as missing, said once in a toast. An engine without conditional writes, or a session under another
  configuration directory than the one in `config-dir`, does not open the boards and gets no tools.
- **Tools**: registered at session start with `$.tool.register` as `mcp__pinboard__<name>` and answered at
  `tool.call`, with the session ID, read at every call, as the agent ID. An error result comes back as the denial
  text. Inside a session that Paseo runs (`PASEO_AGENT_ID` set) the plugin stands down.
- **Rules**: the instructions with the prefix `mcp__pinboard__` go to the model as a note once per session ID
  (`$.session.append`), and are the skill `pinboard:pinboard` as well. Nothing goes in the system prompt: the guard
  plugin `sec-default` passes the prompt hooks of a plugin a person installs by, with a notice to the user each time.
- **Pane**: a band above the prompt while the session owns a board, with a dot while something is unseen and the
  number of queued answers, opens the pane (also `/pinboard-pane`), the board drawn with the elements of the plugin
  API. The module reads the board of the session once a second, which is how a claim by another session shows.
- **Delivery**: `$.prompt.submit` of the flush text while the session runs no turn.
- **A core left from 0.3.0**: the boards stay closed while one may run. The module asks the core named in
  `core.json` to exit when it answers with the ID of the file, waits until nothing listens there and 3.5 seconds
  more, and tries again every 30 seconds while it can't. A `core.json` that changes while the boards are open means
  such a core started again, and the boards close until it is gone. Its manifest allows `127.0.0.1` for this alone.
