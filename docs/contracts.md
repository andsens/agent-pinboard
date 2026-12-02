# Contracts

The interfaces between the parts of Pinboard. Each part is built and tested against these, and against the
fixture, without waiting for another part. A change here is a change for every part: say so in the commit message.

## 1. Parts

- **core** (Go, module `github.com/andsens/pinboard`, binary `pinboard`): keeps the boards on disk,
  serves the view with an HTTP API, and serves the MCP server agents pin through.
- **view** (`web/`): the board in the browser. It knows nothing about any harness and talks to a host only through
  `postMessage` (section 7).
- **host bridge** (`paseo/` for Paseo): starts the core, opens the board from a composer pill, gives agents the MCP
  server, and sends queued answers to the agent once it is idle (section 9). A Claude Desktop bridge is a later step.
- **agents**: pin, update and retract pins, and read answers, through MCP (section 6).

```
agents ──MCP──▶ core ──HTTP + SSE──▶ view ◀──postMessage──▶ host bridge ── harness (Paseo)
                 ▲                                              │
                 └──────────────── HTTP (flush) ────────────────┘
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
| `kind` | string | `decision`, `critical`, `status`, `approval`, `task`, `question` or `html` |
| `summary` | string | what the pin is about, plain text on one line, at most 160 characters |
| `detail` | string | optional; markdown, at most 4,000 characters; the view shows it folded and expands it on a click |
| `links` | list | optional, at most 10; see below |
| `from` | object | who pinned it: `agent` (the agent ID from `?agent=`, section 6) and optional `name` (at most 60) |
| `createdAt`, `updatedAt` | string | RFC 3339 |
| `revision` | number | 1 when pinned, one more after every `pin_update` |
| `previous` | object | after an update: `revision`, `summary`, `detail` and the kind fields as they were before the latest update; left out at revision 1 |
| `changed` | boolean | `true` after an update the view should highlight (section 4) until the view reports it seen; left out when false |
| `unseen` | boolean | `true` on a new pin until the view reports it seen or the user answers it; never on a status pin; left out when false. The view draws nothing for it |
| `draft` | object | optional; what the user has typed or picked and not yet sent (section 4) |
| `answer` | object | optional; the answer queued for the agent (section 4) |
| `rephrase` | object | optional; `note` (text, may be empty) and `at`: the user asked for a rephrase, the agent has it, and the new wording is still to come |

Kind fields left out when empty, as are the optional common fields.

Links: `{"kind": "…", "target": "…", "label": "…"}`, `target` at most 500 characters, `label` optional (at most 80).
Kinds and targets:

| `kind` | `target` |
|---|---|
| `issue` | a br issue ID (`bd-12`) |
| `commit` | `<owner>/<repo>@<sha>` |
| `file` | `path` or `path:line` |
| `message` | the ID of an earlier message in the transcript of the session, as the harness names it |
| `transcript` | a transcript: a file path or a harness session ID, for subagents and workers |
| `url` | an `http`/`https` URL |

The view opens `url` links itself and hands the other kinds to the host (`open-link`, section 7) when the host can
open links; without that it shows the target as text with a copy button.

### Kinds

| Kind | Kind fields | The user can |
|---|---|---|
| `decision` | `options`: optional, at most 6, each `id` (at most 20), `label` (at most 60), optional `description` (at most 160); `multiple`: `true` to let the user pick several options (needs at least 2); `maxChoices`: optional with `multiple`, from 2 to the number of options; `badge`: optional, `blocker`, `default` or `later` (below) | `answer` with one option (with `multiple`: any number of them, at most `maxChoices`), typed text, or both; `rephrase`; `dismiss` |
| `critical` | none: what happened goes in `summary` and `detail` | `acknowledge`, with optional text |
| `status` | none | `dismiss` |
| `approval` | `attachments`: at most 5 (below) | `approve` or `reject`, each with optional text; `answer` with text only, neither approve nor reject, for the agent to read (the user, 2026-12-02); `rephrase`. Reject takes the place of dismiss (the user, 2026-12-02) |
| `task` | `command`: optional, at most 2,000 characters, shown with a copy button; `paste`: `true` to show a box for pasting output back; `warning`: optional, at most 160, shown beside the paste box (for example, check the output for private data) | `done`, with optional pasted `output` (at most 16,000) and text; `answer` with text only (can't do it, did something else); `rephrase`; `dismiss` |
| `question` | `options`, `multiple`, `maxChoices` and `badge` as for a decision; `source`: `agent` (the worker agent ID, at most 200), optional `name` (at most 60) and `transcript` (a link target as for `transcript`) | as for a decision |
| `html` | `html`: one HTML document, at most 64 kB (section 5) | `answer` with a JSON value from the controls in the pin HTML; `rephrase`; `dismiss` |

Every text the user sends with an answer is at most 4,000 characters, apart from task `output`. Every action carries
the text the user typed on the pin, if any: a dismiss, a reject or a rephrase as much as an answer (for a rephrase it is
the note on what is unclear).

- **decision**: a question with an answer line right there. A click on an option is the whole answer and queues at
  once, with whatever was typed; typed text alone is one more answer. When the agent sets `multiple`, the user ticks
  any number of options (at most `maxChoices`) and sends them together, with whatever was typed (the user).
  The agent may set a `badge`: `blocker` when its work waits on the answer, `default` when it goes on with
  a default stated in the pin unless the user overrides it, `later` when it needs the answer before a point the pin
  names. A badge marks the pin and keeps it in its place; `pin_update` with `badge: ""` takes it off.
- **critical**: something the agent did that can't be quietly fixed and the user must know about now: a secret or
  private detail let out (a token in a log, a private detail in a commit), data lost beyond repair (an `rm`, a force
  push, a dropped table, a file overwritten without a copy), or an outward action taken by mistake (a post, a mail, a
  push to the wrong place). The kind was called `leak` before (Persistence, section 3).
  Free-form with expandable detail. It stays until the user acknowledges it; agents can't remove it (section 4).
- **status**: an update that the agent overwrites in place with `pin_update` (a test run, a worker reporting in).
  Finished status pins may stay: the view lists them newest update first in a section of their own, where older ones
  scroll out of view. The agent removes one that turned out wrong; the user may dismiss it. A status pin asks
  nothing, so a dismiss takes it off the board at once: nothing is queued, nothing is sent and there is nothing to
  take back. A later `pin_update` of it pins it again as a fresh status (section 4), so an agent that keeps a status
  up to date goes on without noticing. The user, 2026-12-02, after two dismissed status pins arrived as an answers
  message:

  > Right. The status pins not notifying you was another bead, no? Let's get that in.
- **approval**: an exact change waiting on a go, with what it changes attached. One pin holds one topical change:
  unrelated changes get a pin each, and one change stays in one pin however many hunks or files it spans (the user,
  2026-12-02). Attachments:
  `{"name": "…", "type": "diff" | "text" | "image", …}`, `name` at most 80. `diff` and `text` carry `content`
  (at most 32,000 characters). `image` carries `path`, the absolute path of a PNG, JPEG, WebP or GIF file of at
  most 5 MB that the core reads when the pin is written and keeps with the board (section 3). In Board JSON an image
  has `size` (bytes) in place of `path`; the view gets it from
  `GET /api/boards/{board}/attachments/{pin}/{n}`, `n` the attachment index from 0. Only the images of the current
  revision are kept: an image in `previous` has its `size` but can't be fetched.
- **task**: something only the user can do (rebuild, relaunch, push from the host, run a command on the host). The
  answer is "done", maybe with pasted output.
- **question**: a question a worker sent to the orchestrator, relayed on the board of the orchestrator. `source` names
  the worker. The answer goes to the board owner like any other; the owner routes it back to the worker.
- **html**: free-form, for asks the other kinds fit badly: picking a subset of a list, walking findings one by one,
  naming rounds, comparing images side by side, comments anchored on lines of a draft. Section 5.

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
- `name`: optional, at most 60 characters: the session title of the owner, which the host bridge sets (section 9)
  with `PUT /api/boards/{board}/name` (the user, 2026-12-02). Agents don't name boards.
- `flushedAt`: the time answers last left the queue (a flush or `board_take`); left out before the first.
- `lastPin`: the number of the latest pin ID handed out, so no ID is reused.
- `pins`: in board order, which is also the order of their IDs.
- `dismissed`: the latest 20 status pins the user dismissed, oldest first, kept so that `pin_update` can pin one
  again; left out when empty. The view doesn't show them.

**Creating**: the first pin of an agent without a board creates one, owned by that agent. `board_claim` without a
board ID does the same with no pin.

**Claim**: an agent takes over a board with `board_claim` and the board ID (a session taking over from another
session). The board moves to it whole, with every pin, draft and queued answer. The old owner owns no board from then
on; the next pin of the old owner creates a new board. An agent that already owns a board with pins can't claim another one (tool
error naming the board it owns); an empty board it owns is deleted on a claim.

**Transfer**: the owner hands the board to another agent with `board_transfer` and the agent ID. The same rules apply
to the receiving agent as for a claim. The bridge (section 8) and the API (`PUT /api/boards/{board}/owner`) can do
both too.

**Persistence**: one file per board, `$XDG_STATE_HOME/pinboard/boards/<board>.json` (default
`~/.local/state/pinboard/boards/`), holding Board JSON. Image attachments sit beside it in `<board>/<pin>.<n>`. The core
writes atomically: a temporary file beside it, synced, renamed over the old one, the directory synced. It reads every
board on start, so boards and their queues survive a restart of the core. Without `--state`, a core that finds no
`$XDG_STATE_HOME/pinboard` on start renames `$XDG_STATE_HOME/agent-pinboard`, the directory from before the project
was called Pinboard, to it. A pin stored with the kind `leak`, the old name of `critical`, loads as `critical` and is
written under the new name with the next change of its board. Files of large answers that a flush or `board_take` saved
sit in `$XDG_STATE_HOME/pinboard/answers/<board>/` (section 4).

Boards stay until the user deletes one in the view (`DELETE /api/boards/{board}`). Deleting a board deletes its answer
files too.

## 4. Answers and the queue

Every interaction with a pin is queued. Nothing reaches the agent until the bridge sends the queue or the
agent takes answers with `board_take`.

**Draft**: what the user typed or picked on a pin and hasn't sent. The view stores it in the core as they type
(debounced), so it survives a reload and shows in every open view: `{"revision": 1, "choice": "a", "text": "…",
"output": "…", "value": …}` with the fields that apply to the kind. A pin with `multiple` takes `choices`, a list of
option IDs, in place of `choice`; a pin without it takes `choice` only. `revision` is the revision of the pin they wrote it
against; left out, it is the current revision (the same holds for an answer). Drafts are never sent to the agent.

**Answer**: what the user sent. One per pin; a new one replaces the queued one, and they can take it back before the
flush. `{"revision": 2, "action": "answer", "choice": "a", "text": "…", "output": "…", "value": …, "at": "<RFC
3339>"}`, `action` one of those the kind allows (section 2). Sending an answer clears the draft and `changed`. An answered pin stays
on the board, shown as queued, until it is sent or the agent takes it.

**Skipping**: a pin without an answer stays as it is through a flush. An unanswered pin is not skipped, it is just
not answered yet (the user).

**Taking answers**: the queue is every answer on the board, in board order. Answers leave it in two ways:

- the bridge sends it (implicit Go): once the owner is idle and the board has had no answer change for
  3 seconds, the bridge calls `POST /api/boards/{board}/flush`, which takes the queue out (large answers saved to files; see below), and sends the `text`
  of the result to the owner as one message (section 9). While the owner runs, answers wait in the core, and the user
  can take each back until it is sent; what queued up meanwhile goes as one message at the next idle. The quiet delay
  leaves a moment to take an answer back. Without
  a bridge nothing is sent; or
- the agent takes the answers it picks with `board_take` (section 6): every answer, those of the pins it names, or
  at most a count of them. `board_read` shows the board and which pins have a queued answer without taking anything.

The user, 2026-12-01, on reading the queue:

> Oh. And let the agent decide how much it wants to pick out of the queue. And let it see what is
> answered via query. But once it reads an answer, that decision pin is *gone*. So it really is like a
> message queue without requeuing.

An answer is handed over once. What an agent took never comes back; only answers of a flush can be put back, with
`unflush`, when the bridge fails to send them. The core keeps the pins of the latest flush in memory for that, so
unflush brings back pins the flush took off the board, in their place.

Taking answers records the time in `flushedAt`. Then each pin goes by the action of the answer:

- `answer`, `approve`, `reject`, `done`, `acknowledge`, `dismiss`: the pin leaves the board. A status pin never gets
  this far: its dismiss takes it off the board when the user sends it, with no answer queued.
- `rephrase`: the pin stays, with `rephrase` set (the `note`, from the `text` of the answer, and the time) until the
  agent updates it.

Flush text, the message the bridge sends the agent: a first line `Pinboard answers (<n>), board <board>:`, then one block per
answer after a blank line: `<pin id> <kind> "<summary>": <action>` (a relayed question adds
` (relayed from <agent>, <name>)` before the colon), then `Option: <label>` when an option was chosen (one such line
per entry of `choices`), the text quoted
with `> ` on every line, `Output:` and the output quoted the same way, `Value:` and the compact JSON value quoted,
and `(answered against revision <n>, now <m>)` when the pin changed after the user wrote it.

**Large answers** (the user): an answer whose `text`, `output` and `value` (compact JSON)
together come to more than 2,000 characters is large. A flush takes it out like any answer and saves it to its answer
file (below); the pin leaves the board. The flush text gives it one line in place of its block, for example:

```
p16 task "Run the tests": done, 12.4 kB of output in ~/.local/state/pinboard/answers/b-x/p16-r1.txt
```

that is `<pin id> <kind> "<summary>"` (with the relayed note as above), then `: <action>, <size> of <fields> in
<path>`. The size is that of the file (`640 B`, `12.4 kB`), the fields those of `text`, `output` and `value` the answer
has (`text and output`). The answers of the flush carry `file`, `size` and `head` in place of `text`, `output` and
`value`. When the write fails the answer goes in full.

When the send fails, `unflush` puts the answer back from the stash of the flush, in full, and deletes its file.

The user, 2026-12-02:

> When things are answered: Wouldn't it be better to just notify the agent that an ID has an answer
> now? That way the agent can decide for itself when to fetch it and keep its context better managed.
> Or is that overkill?

and, on the files:

> Couldn't we even put the data in a temp file so the agent can grep it instead of loading it all into context?

> Put the temp files there, add an instruction that the agent can clean up those files whenever it feels like it.

**Answer files**: when a flush or `board_take` takes a large answer, the core writes it to
`$XDG_STATE_HOME/pinboard/answers/<board>/<pin>-r<revision>.txt`, on the host the core runs on (the daemon host,
where agents read files), and hands over `file` (the path), `size` (bytes) and `head` (the first 8 lines, at most 600
characters) in place of `text`, `output` and `value`. The file is plain text with a section per field, `Text:`,
`Output:` and `Value:` (indented JSON), each followed by its content, a blank line between them. When the write fails the
answer comes in full. `board_take` with `inline: true` hands
large answers over in full and writes nothing, for agents that can't read that host. `pin_remove` hands over a large
answer in full. The agent may delete answer files whenever it no longer needs them, with a plain `rm`; `board_read`
lists those still on disk.

**Rephrase** (the user): The user can ask for a clearer wording of a pin, with an optional note. The request
queues like any answer. The agent gets it in the answers message or with `board_take` and calls `pin_update` with the new wording. The pin lands in
place, keeps the same ID, gets `changed: true`, and keeps the wording before in `previous`. The view highlights it until
the user has seen it (`POST /api/boards/{board}/pins/{pin}/seen`, sent when the pin was in view while the window had
focus, or when they answer it). A new pin is reported seen the same way, through its `unseen` flag, without a highlight.

A draft whose `revision` is older than the pin is kept, marked in the view as written against the earlier wording,
with a way to see that wording (`previous`). The same goes for a queued answer the agent updated the pin under: it
stays queued, marked, and the flush text says so.

`pin_update` of a status pin bumps the revision and never sets `changed`: overwriting is what status pins are for.
On a status pin the user dismissed, it pins the pin again with its content and the update: same ID, back in its
place by ID, `createdAt` set to now, no `previous`. The result carries `repinned`. Refusing would make every agent
that keeps a status up to date handle an error for something the user did on purpose, and the user can dismiss it
again.
Every other update sets it, asked for or not. An update clears `rephrase`, and drops the `choice` of a draft when that
option is gone. The same goes for each of the `choices`, and for those past a lowered `maxChoices`; an update that
turns `multiple` on or off drops `choice` or `choices` from the draft.

**Retracting**: the agent removes pins that went stale or that later answers made moot (the user:
"if the agent sees from the other answers *why* it wasn't answered, then it *could* retract the question") with
`pin_remove`. A pin with a queued answer can be removed too; the tool result hands over that answer, so nothing
the user wrote is lost. Drafts on a removed pin are dropped.

**Critical pins**: only the user removes a critical pin, by acknowledging it. `pin_remove` and `pin_update` on a
critical pin are tool errors.

## 5. Free-form pins

An `html` pin carries one HTML document written by the agent. The agent may be prompt-injected, so the document is
treated as hostile: it must not reach anything beyond its own frame, send anything out, or answer for the user.

The view renders it in an iframe with `sandbox="allow-scripts"` (opaque origin, no forms, popups, modals, top
navigation or navigation of other frames) from `srcdoc`. The document starts with `<!doctype html>`, which keeps the
frame in standards mode, then a CSP meta tag: `default-src 'none'; script-src 'unsafe-inline'; style-src
'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`, then `<meta http-equiv="x-dns-prefetch-control"
content="off">`. `default-src` covers fetch, XHR, WebSocket, beacons, subresources, workers (through `script-src`,
which allows no URL, so no `blob:` worker either) and nested frames; `base-uri` and `form-action` close what it leaves
open. No `eval`. Without `allow-forms` a form doesn't submit and fires no `submit` event, so the agent HTML calls
`pinboard.submit` from a click handler (the `pin_html` example does).

The frame can't navigate. The page of the view carries its own CSP, `frame-src 'none'; object-src 'none'; base-uri
'none'; form-action 'none'` (a meta tag in `index.html`). `frame-src` of the parent governs every navigation of a
child frame, including one the child starts itself, while `about:srcdoc` stays allowed (checked in Chromium by
`web/dev/hostile-check.mjs`; other engines unchecked). So `location` changes, a
meta refresh, a clicked link and a `data:` or `blob:` document all end on an error page in that frame without a
request. Without it, a frame could load any URL into itself and leave the CSP behind. The view frames nothing else.

The view puts a small script before the agent HTML that defines `window.pinboard`:

| Member | Meaning |
|---|---|
| `pinboard.draft` | the draft value to start from (the one typed in this view when the core hasn't caught up yet, else the saved one), or `null` |
| `pinboard.answer` | the queued answer value, or `null` |
| `pinboard.revision` | the revision of the pin |
| `pinboard.theme` | `light` or `dark` |
| `pinboard.save(value)` | stores `value` as the draft of the pin (a JSON value, at most 16 kB serialized) |
| `pinboard.submit(value)` | queues `value` as the answer (`action: answer`), same limit; counts only from a click or key press of the user in the frame |
| `pinboard.resize(height)` | asks the view for that height in CSS pixels, 40 to 1,200, until the content changes next; the frame scrolls beyond |
| `pinboard.on("theme", fn)` | calls `fn(mode)` when the theme changes |

The frame sets `color-scheme` on its root to the theme, so system colors (`Canvas`, `CanvasText`) follow light and dark.

Before the API script the view puts a base stylesheet, so agent HTML without any CSS looks like the board: the font of
the board (`13px/1.4 system-ui`) on the root and on form controls, a body margin of 4 pixels, background `Canvas` and
text `CanvasText`. Agent CSS comes later in the document and overrides any of it.

The frame sizes itself to its content: after `load`, and whenever a `ResizeObserver` on its root sees the root change
size, the API script sends a `resize` message with the height of the root. The view clamps it like any other
`resize` and adds the border of the frame. A height the agent asks for with `pinboard.resize` holds until the content
changes size next.

Under that API, frame and view exchange `postMessage` objects `{"source": "pinboard-pin", "version": 1,
"type": "…"}`: from the frame `save` (`value`), `submit` (`value`) and `resize` (`height`); from the view `theme`
(`mode`). Rephrase and Dismiss of the pin sit outside the frame, in the view. The view:

- accepts a message only with origin `"null"` and from the window of a frame that is on the board at that moment;
  a frame replaced by an update or a removal has no window there any more, so nothing it sent late counts;
- takes a `value` only as JSON: it copies it through `JSON.stringify` and refuses it when that fails or gives more
  than 16 kB, so nothing else the structured clone brings goes further;
- counts a `submit` only while the frame has the focus of the view and the view has a transient user activation
  (a click or key press in a frame activates its parents too; browsers without `navigator.userActivation` are judged
  by focus alone), and at most once a second per frame. A submit on load, from a timer or forged by another script
  is dropped. `save` needs no gesture: a draft answers nothing;
- clamps `resize` to 40 to 1,200 pixels (the height of the document, the border of the frame comes on top) and ignores
  anything that isn't a finite number;
- rebuilds a frame only when the pin itself changes (new revision, answer, rephrase); a draft it saved or a theme
  change doesn't reload it. A rebuilt frame starts from the newest draft.

Messages it drops it logs to the console of the view. The core checks value, size and action again (section 2).

What a browser sandbox can't close, and stays open:

- WebRTC: `RTCPeerConnection` is not governed by CSP or the sandbox, and a STUN or TURN server named in it can carry
  data out. Removing the constructor before the agent HTML doesn't hold: a nested `about:blank` frame has it again.
- DNS: a resource hint (`dns-prefetch`, `preconnect`) may still resolve a name chosen by the frame in some browsers,
  leaking what it encodes in the name; the prefetch meta tag turns off what the browser lets it.
- Resources: a frame can loop or allocate until its renderer stalls, which takes the view with it when the browser
  runs both in one process.
- Deception inside its box: the frame can draw what looks like other pins or controls within its own up to 1,200 pixels.

A host that can turn WebRTC off for the view (Paseo through Electron settings, for example) should.

## 6. MCP server

The core serves an MCP server at `POST /mcp?agent=<agent ID>` on the address of the core. Transport: streamable HTTP,
stateless; every request gets one JSON body back, notifications and responses `202 Accepted`; `GET /mcp` is `405`.
Protocol versions as beads-graph: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, answering `initialize` with
the client version when it is one of these, else the newest.

`?agent=` names the calling agent: the host bridge puts it in the URL (Paseo: the agent ID). The core finds the board
of the caller by it. A call without `?agent=` is a tool error for every tool.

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
| `pin_html` | common; `html` (required) | as above |
| `pin_update` | `pin`; any content field of the kind of that pin (`summary`, `detail`, `links` and the kind fields; each given field replaces the old one whole) | `pin`, `revision`; `stale`: `true` when a draft or queued answer now refers to an older revision; `repinned`: a note, when the pin was a status the user dismissed and is on the board again |
| `pin_remove` | `pins`: pin IDs; optional `reason` (at most 160, shown to nobody, kept for the log of the core) | `removed`: the IDs; `answers`: the queued answers of removed pins, as in `board_take`; `missing`: IDs not on the board; left out when empty. A status pin the user dismissed counts as removed, and `pin_update` can't bring it back after that |
| `board_read` | none | read only: `board`, `name`; `pins`: each `id`, `kind`, `summary`, `revision`, and `badge`, `queued: true`, `draft: true` or `rephrase` where they apply; `queued`: the number of queued answers; `files`: the answer files of the board still on disk, each `pin`, `revision`, `path`, `size`, left out when none. Without a board: `board: null` and no pins |
| `board_take` | optional `pins`: pin IDs; optional `count`: at most that many, 0 for no limit; optional `inline`: large answers in full instead of in a file | takes those answers out of the queue, in board order, all of them without arguments (section 4): `board`; `answers`: each `pin`, `kind`, `summary`, `action`, `revision` (of the answer), `pinRevision`, and `choice`, `label` (of the option), `choices` and `labels` (for a pin with `multiple`), `text`, `output`, `value`, `source` where they apply, and for a large answer `file`, `size`, `head` in place of `text`, `output`, `value` (section 4); `left`: answers still queued; `missing`: given pins without a queued answer, left out when none. Without a board: `board: null`, no answers |
| `board_claim` | optional `board` | `board`, `name`, `pins` (a count), `from` (the previous owner, left out when none). Without `board`: creates the board of the caller |
| `board_transfer` | `agent`: the agent ID to hand the board to | `board`, `owner` |

### Guidance

How agents use the board lives with the server, in the server instructions (`initialize`) and in the tool
descriptions, as in beads-graph. Claude Code cuts both at 4,096 characters, so the instructions stay under 3,072
characters and every description under 3,840, checked by a test.

The server instructions cover:

- What the board is: the place for what needs the user, in view while other output scrolls past. Whoever enabled the
  server wants asks there, so the instructions state it as a rule: every ask of the user (decisions, approvals, tasks
  only they can do, relayed worker questions, critical incidents) goes on the board, never only in chat. In chat at most a one-line
  pointer to the pin, without the question or its options. A turn that would end on questions ends with pins. Long
  work gets a status pin. Chat keeps explanations and results.
- One board per session; a session taking over from another claims the board of that session first (`board_claim`).
- Keep the board clean: retract what went stale or got answered some other way, overwrite a status pin instead of
  adding another on the same subject, never leave an ask that no longer needs the user. Finished status pins may stay.
- Answers arrive as one message once the agent is idle (the bridge sends them), or with `board_take`; `board_read` shows which pins have a queued answer.
  When the user types "go pinboard" in the chat, the agent takes every queued answer with `board_take`. Read the board
  before asking again. An unanswered pin is not a "no".
- A rephrase request means `pin_update` with clearer wording on the same pin.
- Be short: the caps are hard, the summary fits on a card, the rest goes in `detail`.
- Which tool description holds what: each `pin_*` tool says when to use that kind and gives one example; `pin_html`
  holds the callback API of section 5, a working example, and the shape of the value in `board_take` and the
  answers message.
- How to link to the board in chat: `<public URL>/?board=<board>` when the core has `--public-url`, else
  `http://<host>/?board=<board>`, with `<host>` the `Host` header of the request when it is a loopback address.

## 7. HTTP API and view

The core listens on `127.0.0.1` with a port it picks, or the one given with `--listen <addr>` (a port that is taken
is tried again for 5 seconds, then the core exits naming it), and prints
`listening <url>` as the first line on stdout, so a bridge that starts it can read the URL. `--listen` may be given
more than once: the core then listens on every address, and the line names the first. `--public-url <url>` is the
address of the core in links meant for the user, such as the board link in the server instructions (section 6), for a
core the user reaches at another address than the agents do (a core in a sandbox, reached from the host through a
port grant). Command line:
`pinboard serve [--listen <addr>]... [--public-url <url>] [--state <dir>] [--web <dir> | --dev <web-dir>]
[--detach]`, `--state`
replacing `$XDG_STATE_HOME/pinboard` and `--web` naming the directory of the built view. `--detach` runs the
core as a process of its own that outlives the caller (a new session; on Windows, no console and a process group of
its own), its output appended to `core.log` in the state directory; the caller prints the core's `listening` line and
exits 0 once the core listens, or exits 1 with the end of the log when the core exits first. A busy port is tried
again for 5 seconds on Windows too. Without `--web` the core looks for
`../share/pinboard/web` beside the binary (where a Nix package puts it), then `web/dist` in the working
directory, each holding an `index.html`; without either, `GET /` serves a short page saying the view isn't built.

Any request with an `Origin` header other than `http://127.0.0.1`, `http://localhost` or `http://[::1]` (any port),
the origin of `--public-url`, or `http://<addr>` of a further `--listen` address that names a host (`0.0.0.0` and
`[::]` name none) is refused with `403`, for `/mcp` and for every write under `/api`.

| Method and path | Answer |
|---|---|
| `GET /` | the view: the static files of the built view directory (above) |
| `GET /pin.html?board=<board>&pin=<pin>&theme=<mode>` | one free-form pin on a page of its own (below) |
| `GET /api/health` | `204 No Content` while the core runs; for probes that only ask whether the core is up |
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
| `POST /api/boards/{board}/unflush` | `{"answers": [<as flush gave them>]}`: puts answers of the latest flush back after a send failed, bringing back pins the flush took off, for pins without a newer answer, and deletes the files the flush saved for them; `{"restored": <n>}` |
| `GET /api/events` | server-sent events: `event: board` with `{"id": "<board>"}` after every change to that board; `event: boards` with an empty data line after a board was created, deleted, renamed or changed owner. A client that fell behind gets `event: boards` and refetches what it shows. In dev mode also `event: reload` with an empty data line after every rebuild of the view (below). The view opens one stream per browser and origin, not one per view: a browser gives a host at most 6 HTTP/1.1 connections, and each stream holds one. The view that holds the Web Lock `pinboard.events` follows the stream and passes each event to the other views over the BroadcastChannel of the same name; when it goes, the next view takes over |
| `GET /api/dev` | dev mode only: `{"dev": true}`; `404` without `--dev` |
| `POST /mcp` | the MCP server (section 6) |

Pins with an unknown board or pin answer `404`. A write that changes a board sends `event: board`, including the
writes of the writer itself. Error answers carry `{"error": "<message>"}`.

### View URL

| Parameter | Values | Default |
|---|---|---|
| `board` | a board ID | none: the view lists the boards, a click opens one |
| `theme` | `light`, `dark` | `prefers-color-scheme` of the browser |

The board fills its panel: a header with the board name and the counts (waiting, queued), then three regions that
each scroll on their own. The header has no Go: a queued answer goes to the agent when it is idle (section 4).

- Important, at the top, without a heading: the critical pins. It takes no space while there are none and at most part of the
  panel while there are.
- The middle region, most of the space: decisions, questions, approvals, tasks and free-form pins, in board order.
- Status, at the bottom: status pins, newest update first, so older ones scroll out of view. It stays on the board,
  empty or not, for now, as tall as its pins and at most part of the panel. Clear all on its top border dismisses
  every status pin. A dismissed status pin disappears at once.

Pins are compact, about as dense as a terse numbered list in a chat. A pin shows no kind label, pin ID or session
name (the board header names the session); the coloured left edge tells the kind. Its first line is the summary, with
a lead-in before a colon in bold, then the relative age (`now`, `5m`, `3h`, `2d`, then the date), and on the right the
actions of the kind as small icon buttons with tooltips and accessible names, always in this order from left to right:
the check (send, done or approve), reply, rephrase (a speech bubble with a circular arrow), then dismiss, or reject
in its place on an approval (the user, 2026-12-02). A critical pin has one dismiss button (the `acknowledge` action), plus a reply icon that opens the optional note, which goes
with the dismiss. A free-form pin has the check too: it sends the value the frame last saved, and is disabled until it
saved one. An approval and a task have a reply icon as well, and no note icon: it sends the
text alone, and opens the field while it is empty. The user, 2026-12-02, on an approval that had both:

> The send a note and the reply cover the same interaction. Let's just do one. And I'd go with "reply".

On a free-form pin without a send icon:

> Not even a send?

A small row below holds links,
where a relayed question came from, and toggles for the detail, attachments and earlier wording, all folded. The last
toggle on that row takes the rest of the line as the click area. In front of the summary sit small markers: the
badge the agent set on a decision or question (`blocker`, `default`, `later`), reworded, and written
against an earlier wording. A badge changes nothing about where the pin sits.

Options are buttons. A click on one queues it as the answer at once, with any typed text; a click on the queued option
takes it back, a click on another replaces it. Typed text is one more option: a one-line field that grows as the user
types. Every text field takes the same keys (the user, 2026-12-02): Shift+Enter starts a new line, Enter or
Ctrl+Enter sends the action of the kind. Every icon action carries the typed text too. On a
decision or question the check icon sends the typed text; with nothing typed it moves the focus to the field.
Enter is only a shortcut: every action it sends has its icon, whose tooltip names the shortcut, and no
placeholder points at it. There is no row of buttons under a pin. The user, 2026-12-02, on a one-click pin without it:

> A send button was swallowed

> Ctrl+Enter should always just be an alternate interaction. Not primary

On a pin with `multiple` the options are checkboxes, and a tick queues nothing: the ticked set is the draft, saved to
the core like any draft, so it survives a reload. A check icon in the icon row, with the tooltip
"Send", queues the ticked set with any typed text; Enter in the text field does the same. With nothing ticked or typed
the icon moves the focus to the field. Unticking everything leaves an empty draft. Once `maxChoices` are ticked the
others are disabled. A queued pin shows its set ticked; a tick on it takes the answer back and makes the changed set
the draft.

The user, 2026-12-02, after a pin went out with two of the ticks they meant to make:

> woops. Options need a check button. Otherwise they can disappear mid-interaction

A queued answer stays on the pin, shown as queued: the pin dimmed, the chosen option marked, its fields kept and
read-only with what was sent, and in place of the action icons the action when it isn't an answer (Dismissed,
Approved, Done…) and a take-back icon. A queued pin keeps its height, so nothing below it moves. A free-form pin
still swaps its frame for a queued line. The user, 2026-12-02:

> Oh. The textfields collapsed when sent. So the cards still change height. That's bad.

A queued pin stays until it is delivered or the agent takes it. A pin that leaves the board (delivered, taken or
removed) stays where it was, faded and inert, until the page has had no pointer movement, click, key, scroll or focus
change for 2 seconds; then every pin waiting to go goes at once. Pins below never move under the pointer, so a click
meant for one pin can't land on the next (the user, 2026-12-02):

> When you want to retract an answer and click, but the card is move off the queue the instant you click, you instead dismiss whichever card is further down.
> There's also the issue of things jumping around when things are moved off.
> We can fix both by not letting taken cards collapse immediately, instead there is a countdown that is reset when there is interaction. I'd say 5s.

After trying it, the same day:

> OK. 5s feels long. Do 2s instead.

Editing a draft makes it current: the view saves it with the
revision of the pin as shown, so the mark "written against an earlier wording" stays only on a draft the user hasn't
touched since the update.

### Pin page

`pin.html` shows the frame of one free-form pin and nothing else, for a host that draws the board itself (the native
board of the Paseo bridge, section 9). The frame is the one of section 5, under the same page CSP as the board, and it
saves its draft and sends its answer to the core itself, as the board does. The page draws nothing while the pin has a
queued answer or is gone; the host shows that. It rebuilds the frame by the rules of section 5, follows the theme from
`theme` and the host message `theme`, and tells the host its height with `size` (section 8) whenever it changes.

### Dev mode

For working on the view while agents use the board: `pinboard serve --dev <web-dir>` serves the view from
`<web-dir>/dist` on disk, runs `npm run --silent build` in `<web-dir>` once at start and again after every change under
`<web-dir>/src` or `<web-dir>/static` (polled), and sends `event: reload` after each build that succeeded. A failed
build is logged on stderr and sends nothing. The view reloads itself on that event and comes back where it was: the
board from its URL, the scroll position and the expanded details from `sessionStorage`, drafts from the core. In dev
mode `GET /api/dev` answers, and the view shows its dev controls box (web/README.md). `web/`'s own `npm run dev` does
the same against the fixture, without a core.

## 8. View ↔ host messages

When the view runs in an iframe, it talks to the host with `window.postMessage`. Every message is an object:

```json
{ "source": "pinboard", "version": 1, "type": "…" }
```

Receivers ignore messages with another `source`, a `version` they don't know, and types they don't know. There is no
Go message any more: the bridge sends the queue by itself (section 9), and a host ignores a `go` from
an older view.

### Host → view

| Type | Fields | Meaning |
|---|---|---|
| `hello` | `host` (for example `"paseo"`), `capabilities`: subset of `open-link`, `open-session` | the host is there and what it can do; the view offers only those controls |
| `theme` | `mode`: `light` or `dark` | the theme of the host changed |
| `board` | `id` | show this board (the pill of another agent was pressed in the same panel) |

### View → host

| Type | Fields | Meaning |
|---|---|---|
| `ready` | none | the view has loaded; the host answers with `hello` |
| `size` | `height`: CSS pixels | the pin page (section 7) is this tall; the host sizes its frame to it |
| `open-link` | `link`: a link object (section 2) | open it in the host as well as the host can: a `message` scrolled to, a `transcript` or session opened, a `file` opened in the editor, an `issue` on the graph |
| `open-session` | `agent` | show this agent in the host (the `source` of a relayed question, the owner of a board) |

The view sends only the types the host listed in `capabilities`.

The host takes a message only when `source` of the event is the window of the iframe of the view. A free-form pin
(section 5) runs in a frame inside the view and can post to `top` too, with `source: "pinboard"`; a host that
checked only the fields would let it open links or sessions. The view checks the same the other way: it reads only
messages from its parent.

## 9. Paseo bridge

The bridge is a Paseo plugin in `paseo/`, shipped through the `plugins` option of agent-sandbox. It
follows the beads-graph plugin (`paseo/server/bridge.ts`, `client/session-pills.ts`, `server/view-server.ts`).

- **Core**: starts `pinboard serve` on the daemon machine on first use (the binary set in the plugin settings,
  else the one shipped with the plugin through Nix, else `pinboard` on `PATH`), with `--state` when the settings
  name a directory, reads `listening <url>`, and stops it with the plugin. The core listens on a fixed port,
  `--listen 127.0.0.1:48790` by default, the same for the packaged and the dev plugin, so the MCP URL an open agent
  holds keeps working across restarts of the core, plugin reloads and the switch between the two. The
  setting Port changes it; `0` lets the core pick a free port on every start. The setting Extra addresses adds a
  `--listen` per address (a host gets the port of the setting Port), and Public URL passes `--public-url` and stands
  in for the core URL in everything the user opens from the native board (Open in browser, the frame of a free-form
  pin). Both are empty by default, so the core listens on loopback only; agents keep the loopback MCP URL either way.
  The setting Core URL points the plugin at a
  core that runs elsewhere (`pinboard serve --dev web`) instead: view, API and MCP server all come from there.
- **Dev plugin**: the same `paseo/` installed from a checkout under another ID (`pinboard-dev`, as
  beads-graph has `beads-graph-dev`), with the packaged plugin switched off. Paseo tells a plugin neither its
  directory nor its ID, so the plugin knows it runs from a checkout because `server/packaged.ts` says so (the Nix
  package replaces that file), and finds the checkout in the daemon config (`$PASEO_HOME/config.json`): the one enabled
  directory plugin whose manifest ID is `pinboard` and whose parent holds the Go module of the core. The setting
  Checkout names it instead. The dev core runs in the checkout with `serve --dev web` (so the view rebuilds and open
  boards reload), on the same state directory: the Binary setting when set, else the core built from the checkout
  inside `nix develop`. A reload of the plugin restarts it, with the Go code as it is then.
- **MCP**: in `agent.open.before` adds the MCP server `pinboard` at `<core>/mcp?agent=<agent ID>` to every
  interactive agent on every launch, never stored with the agent.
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
- **Pill**: a composer pill labelled "Pinboard" on every agent that owns a board, without counts (the user: "The
  pinboards don't need numbers, and any extra detail seems to be lost anyways."). While the board has something
  unseen (`unseen` above 0 in the board list: a new pin or a highlighted update) the pin icon of the pill carries a
  small dot in the accent colour. The SDK pill (0.18) has no badge, so the dot is drawn by a component
  icon (`client/pill-icon.tsx`). A press opens the agent panel `board`, which shows the board of that agent.
- **Native board**: the agent panel draws the board with React Native components, so it works in every Paseo client
  (desktop, browser, iOS, Android; on the daemon host or remote). SDK 0.18 has no web view and no plugin HTTP routes,
  so board and answers go through the plugin server (decided 2026-12-02, "Hybrid"). The subscription `board.watch`
  (input: the agent ID) sends the board the agent owns, whole as Board JSON, or null while it owns none: the plugin
  server finds it by owner in the board list, fetches `GET /api/boards/{board}` when the list moves it or
  `event: board` names it, and sends it when it changed. The RPCs `pin.draft`, `pin.answer` (null takes the answer
  back; `seen` reports the pin seen too), `pin.seen` and `pin.attachment` (an image as its content type and base64)
  call the matching API of section 7. The board looks and acts as the view does (section 7), with the rules of the
  view: `web/src/types.ts`, `logic.ts` and `pin-ui.ts`, of which the plugin keeps a generated copy in
  `paseo/shared/board/` (Paseo compiles only files inside the plugin). The critical region folds on a press of its
  heading. Enter sends from a field only where a client has a keyboard with Shift (Paseo on desktop and in a browser);
  on a phone the icons send. The HTML of a free-form pin shows in a frame of the pin page (section 7) where the client
  reaches the core (`GET /api/health` answers): Paseo on desktop or in a browser on the daemon host. Elsewhere the pin
  says it can't show its controls and offers Open in browser, which opens the board in the view of the core; the same
  goes for an image attachment that can't be drawn. That link opens only on the machine that runs the core, and the
  text says so where the client can't reach it.
- **Delivery** (implicit Go): the bridge follows the status of every agent (the agent list of the
  daemon) and the boards. A board with queued answers goes to its owner when the owner is `idle` and the board has had
  no answer change for 3 seconds: the newest `answeredAt` of the board list, or a change of `queued` (a take-back)
  the bridge saw, whichever is later. It then reads the owner (`GET /api/boards/{board}`; a board without an owner is
  not flushed, nor one whose owner left idle meanwhile), calls `POST /api/boards/{board}/flush` and sends the `text`
  to the owner with `agents.ref(owner).send(text)`. When the send fails it posts the answers back with `POST /api/boards/{board}/unflush` and tries again after 30 seconds or when the status of the owner changes. One
  send per board at a time; after a send the owner counts as busy until its status leaves `idle` (or 10 s
  passed), so a later answer can't reach it mid-turn. Agents in any other status (`running`, `initializing`,
  `error`, `closed`) and archived ones get nothing until they are idle.
- **Links and sessions**: `open-session` opens that agent. `open-link`: a `transcript` or `message` target that names
  an agent of the host opens that agent, a `commit` opens on GitHub, a `url` opens outside; for every other target
  Paseo shows the target in a toast.
- **Messages**: the plugin takes a message only from the window of the frame of the pin page, at the origin of the
  core (section 8).

## Open points

Choices made here that the design, the findings and the decisions leave open. Each is the simplest thing that
works; correct any of them.

1. Caps: summary 160 characters, detail 4,000 (markdown), up to 6 options, up to 10 links, up to 5 attachments
   (text 32,000 characters, images 5 MB by file path), html 64 kB, answer text 4,000, pasted output 16,000.
2. Decisions and relayed questions take one option or typed text or both; several options only when the agent sets
   `multiple` (the user). The free-form pin covers richer picking.
3. Attachments only on approvals. Tasks carry a command, decisions options; any pin can link.
4. One MCP tool per kind (`pin_decision` … `pin_html`), so each schema carries the caps and fields of one kind.
5. Answered pins stay on the board, shown as queued and revocable, until sent or taken with `board_take`; then they leave. A status pin
   the user dismisses leaves at once, with nothing queued. Status pins the agent leaves stay, with no limit on how many.
6. Drafts live in the core (so a reload and a second view keep them), never in the browser alone.
7. A relayed answer goes to the owner of the board (the orchestrator), which routes it back to the worker; the
   bridge doesn't deliver to the worker directly.
8. The core holds board ownership; the Paseo label `pinboard.board` mirrors it and a relabel by hand is
   passed on as a transfer.
9. Boards stay until the user deletes them in the view; nothing expires by itself.
10. Every `pin_update` of a non-status pin highlights it, asked for by a rephrase or not.
11. Removing a pin with a queued answer hands the answer to the agent in the `pin_remove` result.
12. The queue goes through the bridge as one Paseo message, only to an idle agent and after 3 quiet seconds on the
    board; a failed send puts the answers back in the queue. Mid-turn delivery (steering) is left out.
13. Free-form pins get no network, no same origin and no navigation; images in them only as `data:` URLs. WebRTC,
    DNS through resource hints and resource exhaustion stay open (section 5).
14. The Origin check of `/mcp` covers every write under `/api` as well.
15. Link targets for `message` and `transcript` are whatever ID the harness uses; the host decides whether it can
    open them.
16. Text caps count characters; `html`, html answer values and images count bytes. Link targets and `source.transcript`
    are at most 500 characters, agent IDs at most 200 (both set by the core).
17. Image attachments are read from an absolute path; only the images of the current revision are kept.
18. The core serves the built view from a directory (`--web`, or found beside the binary) instead of embedding it, so
    the Go build doesn't depend on the view build.
19. The pins of the latest flush, kept for `unflush`, live in memory only: a restart of the core between a flush and its
    unflush brings back only answers of pins still on the board.
20. Free-form pins get no `allow-forms`, and their CSP has `form-action 'none'` as well: a form posting to any URL
    would otherwise get past `default-src`, which doesn't cover form targets. Agent HTML submits from click handlers.
21. An edited draft takes the current revision; only an untouched draft keeps the mark of an earlier wording.
22. Dev mode reports itself through `GET /api/dev`; without `--dev` the endpoint doesn't exist.
23. A free-form submit counts only during a click or key press of the user in that frame. Agent HTML that submits on
    its own (after a timer, on load) is dropped; an agent wanting that uses `save` and asks the user to send.
24. The view drops frame messages it refuses without telling the frame; agent HTML can't tell a refused submit from
    a slow one. A `refused` message to the frame would fix that if agents need it.
25. The view itself gets a CSP of four directives only (`frame-src`, `object-src`, `base-uri`, `form-action`); a
    full policy for its scripts and styles waits until something needs it.
26. The board label is written through the paseo CLI, since the plugin SDK has no label write; without the CLI on the
    daemon the label stays as it is, and pills and panels still work from the board list of the core. Labels can't be
    removed through the CLI, so "no board" is an empty value.
27. `hello` can't list which link kinds a host opens. The Paseo bridge shows a target it can't open (`file`, `issue`, a
    transcript path) in a toast.
28. WebRTC in the pin page stays on: Paseo gives a plugin no way to turn it off for its iframe (no iframe
    attribute or permissions policy covers `RTCPeerConnection`, and the WebRTC policy of Electron is app-wide). Section
    5 lists what that leaves open.
29. The pill shows no counts (the user); the view header has them.
30. Closed: decision classes are badges set by the agent (`blocker`, `default`, `later`) that leave pins in their
    place (the user).
31. Closed: several options per pin when the agent sets `multiple` (the user).
32. The quiet delay is a constant of the bridge (3 seconds), measured from `answeredAt` in the board list and from the
    changes of `queued` the bridge sees.
33. The dev plugin finds its checkout in the daemon config, since Paseo gives a plugin no directory; the Checkout
    setting overrides that when several checkouts are installed.
34. An answer is large above 2,000 characters of `text`, `output` and `value` together, a constant of the core
    (`LargeAnswer`). The notice gives the size in bytes.
35. Answer files stay until the agent deletes them or the board is deleted; nothing expires them for now.
