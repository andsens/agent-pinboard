# Board library

The boards of Pinboard as a TypeScript library without a process of its own: the pin model, the rules for pins
and answers, the store that keeps each board in a file, the tools agents pin through, and the texts that tell
agents how to use them. The Paseo plugin and the Claude Code plugin keep the boards themselves with it. It took
over from the Go core of 0.3.0 and before, whose files and answers it keeps. The contract is
[docs/contracts.md](../docs/contracts.md), sections 2 to 6.

The files in `src/` import nothing but each other: no Node module and no npm package. A host that can load only
plain `.ts` files with relative imports can load them as they are. `tsconfig.json` checks `src/` without the
types of Node, so a use of a Node global fails the type check.

| File | Holds |
|---|---|
| `src/types.ts` | kinds, caps, and the types of pins, boards and answers |
| `src/validate.ts` | the rules a pin, a draft and an answer must pass |
| `src/store.ts` | the store: every operation of agents, of the user and of the host on a state directory |
| `src/storage.ts` | the file system the store asks the host for, and the names of scratch files |
| `src/frame.ts` | a frame around a text for a storage that must prove a read whole |
| `src/json.ts` | Board JSON, read and written as the Go core does |
| `src/flush.ts` | the message that carries answers to the agent, and large answers |
| `src/tools.ts` | the twelve tools as definitions (name, description, input schema) and as functions |
| `src/guidance.ts` | the instructions for a session and the tool descriptions |
| `src/text.ts` | refusals (`BoardError`) and text helpers |
| `src/index.ts` | everything a host imports |
| `node/storage.ts` | the storage over Node, outside the library |

## Use

```ts
import { callTool, instructions, Store, toolDefinitions } from "./board/src/index";

const store = await Store.open(storage, stateDir, { onChange: (board, list) => redraw(board, list) });

// the tools: register each definition, call the function with the ID of the calling session
for (const tool of toolDefinitions("mcp__pinboard__")) register(tool.name, tool.description, tool.inputSchema);
const { result, isError } = await callTool(store, "pin_decision", sessionId, { summary: "Files or SQLite?" });

// the user side
await store.putAnswer(board, "p1", { action: "answer", text: "Files." });
const { text, answers } = await store.flush(board); // send `text` to the owner
if (sent) await store.delivered(board); // else the board can't be let go in a claim
else await store.unflush(board, answers); // the send failed: back in the queue
```

- **Tools**: `tools.pin_decision(store, agent, input)` and so on, one function per tool, give the result the Go
  core gave, with the keys in the same order, and throw a `BoardError` for a mistake of the agent. `callTool`
  turns that into `{ result: { error }, isError: true }`, the shape of an MCP tool result. `goJSON(result)` gives
  the JSON text the Go core put in the text block.
- **User side**: `putDraft`, `deleteDraft`, `putAnswer`, `deleteAnswer` (take an answer back), `rephrase`,
  `dismiss`, `seen`, `attachment`.
- **Host**: `list`, `get`, `flush`, `unflush` (requeue after a failed delivery), `delivered` (confirm a delivery),
  `setOwner`, `setName`, `delete`, `ownedBy`. A board whose last flush is neither confirmed nor put back is not let
  go in a claim or transfer, though it has no pins: the 409 keeps the board that unflush needs.
- **Guidance**: `instructions(prefix)` and `toolDefinitions(prefix)` name every tool they mention with the prefix
  in front, as the session sees the tools. The `name` of a definition stays bare. With the prefix
  `mcp__pinboard__` the instructions are about 3,200 characters, over the limit of 3,072 the texts keep without a
  prefix and under the 4,096 at which Claude Code cuts.
- **Validation**: the library checks every input itself, by the rules of the Go core. They cover every cap and
  every required field of the schemas. Where the Go core took more than the schemas say, the library does too: a
  field given as `null` counts as left out, and a pin tool takes an empty `badge`. A refusal for a broken rule
  (a cap, a required field, a wrong option) has the text of the Go core, but where that named the core. A
  refusal for a value of the wrong type or for a field the tool doesn't know is worded by the library, since the
  Go core left those to its JSON decoder. Every public function throws only `BoardError` for bad input, with status 400, 404 or 409; any other
  error is a failure of the storage.

## Storage

The store reaches the file system through the `Storage` interface of `src/storage.ts`, which the host
implements:

```ts
read(path): Promise<{ text: string; version: number } | null>
write(path, text, { ifVersion }): Promise<{ ok: boolean; version: number }>
remove(path, { ifVersion }?): Promise<boolean>   // true when this call removed the file
list(dir): Promise<{ name: string; kind: "file" | "dir" | "other" }[] | null>
stat(path): Promise<{ kind: "file" | "dir" | "other"; size: number } | null>
readBytes(path, { offset, length }?): Promise<Uint8Array | null>
copy(from, to): Promise<void>
```

There is no call that makes a directory, renames a file or takes a lock. A directory appears with the first
file written under it. Files are made with mode 600 and directories with mode 700.

Three duties are the storage's, and everything under "Guaranteed" below rests on them:

- **`read` gives a whole text**: the text of one finished write, never a part of one or a mix of two, together
  with a version.
- **`write` is conditional and in one step**: it writes only while the file still has the version given, and
  `ifVersion: 0` writes only while the file is absent. With `ok: false` nothing changed. Among all writers of one
  state directory, of two writes on one version one gets `ok: true`.
- **`remove` with a version** removes only while the file still has it. It gives true when it removed the file
  and false when it removed nothing, because the file was missing or has another version.

The store does not care what the bytes on disk are beyond what `read` gives back, so a storage may keep a text
in a frame to prove it whole. `frame(text)` puts a header line with the length and a checksum in front, and
`unframe(data)` gives the verdict `whole` with the text, `torn` (empty, cut short or mixed: read again), or
`legacy` for JSON without a header, which is a file from before. Answer files are written with `write` and
never read back by the store, and images go through `copy`: a storage that frames may leave both plain.

`node/storage.ts` is the storage over the file system of Node, for a host where one process serves the state
directory. It replaces a file through a temporary file and a rename, takes a hash of the text as the version,
and checks the condition inside a queue per path. That queue holds within one process only. It creates a file
with a hard link, and with an exclusive create where the file system has none, which writes the content in
place. On Windows a rename that finds the target held open is tried again a few times. It is no part of
the library: it imports Node modules.

One call of a host may be limited in size (4 MiB in Claude Code), and an image may be larger (5 MiB). The store
therefore takes an image in with `copy`, reads only its first bytes to tell the kind, and gives it out in parts.
A board file has no such way around the limit.

The layout is that of the Go core, and a board file has the content the Go core wrote, byte for byte:

```
<state>/boards/<board>.json                      Board JSON, indented by two spaces
<state>/boards/<board>/<pin>.<n>.r<revision>     the image of attachment n of a pin, placed at that revision
<state>/answers/<board>/<pin>-r<revision>.txt    a large answer a flush or board_take saved
<state>/owners/<hash of the agent>               the board being made or taken for an agent
```

New with the library are the markers under `owners/`, the revision in the name of an image, and scratch files,
named `.<name>.<milliseconds>-<random>.tmp`: an image on its way in, or the temporary file of a storage.

**A state directory belongs to one host and one kind of storage.** What carries over, and what does not:

- A state directory of the Go core is read as it is: its boards, its answer files, and its images, whose names
  have no revision.
- The way back is not promised. The Go core does not find an image the library stored, and it reads no file
  that a storage framed. The Node storage reads no framed file either.
- The Go core and a host of the library must not use one directory at the same time, and neither must two hosts
  with different storages: they do not see the conditions of each other.

### Clean-up

One rule, run by `Store.open`: a scratch file or a marker older than a minute is from a process that died and
is removed. No operation runs for a minute, so nothing in use is touched. A storage that needs temporary files
names them with `scratchName` and gets them cleared the same way. An image no pin of its board holds is removed
at open too, and after every change that can drop one: the files are listed before the board is read, and an
image has a name of its own per revision, so an image that another writer is placing is never among them.

An answer file can't be told old from new, since the storage gives no time of a file. So none is swept. The one
way a file could be left behind is closed where it happens: a take or flush that saved a file for a board that
was deleted meanwhile removes the file again and hands the answer over in full. The storage has no call that
removes a directory, so the empty directories of a deleted board stay.

## Several processes on one state directory

The Go core was the one process on a state directory. It held every board in memory behind one mutex and wrote
each change to disk. The library is built for several processes on one directory, as when every session of a
host runs a copy of its own, and none of them can keep the others out. So a store keeps no board in memory and
takes no lock. Every change reads the board with its version, changes it, and writes it back on the condition
that the version still holds. When another writer was faster, the change starts over from the read.

A change is tried ten times, with pauses that grow and add up to less than 2.4 seconds; then the call is refused
with status 409: the board is busy. Most calls are one such round. A first pin and a claim are up to three, one
after the other (the marker, the board, the change), so up to about seven seconds of pauses in the worst case,
with the time the storage takes on top. A round is repeated, at most four times, only when the board changed
owner under the call. A host with a budget per call plans with these numbers; the library has no deadline over
a whole call.

A host without a timer gives the store a `sleep` in its options; `Store.open` fails without one.

### Guaranteed

These hold among all stores on one state directory whose storage keeps the three duties above for all of them.
For `node/storage.ts` that is one process. For a storage over a host that gives conditional writes between
processes, it is as far as that host carries them.

- **No update is lost.** A change is computed from the board it replaces, and the board file is the unit of the
  conditional write.
- **A pin ID is used once per board**, for the same reason.
- **An answer is handed over once.** `board_take`, `pin_remove` and `flush` take answers off the board in one
  conditional write. Of two at the same time one gets the answer.
- **A board ID has one creator.** A board is created only while its file is absent, under a random ID that is
  made once: a deleted board does not come back under its ID.
- **A refusal changes no pin and no answer.** A `BoardError` is thrown before the board is written, and images
  staged for the call are removed. Two things may stay from a call that ends busy (409): the empty board and the
  marker a first pin made before its change lost ten races, which the next call of the agent uses, and the
  empty board a claim let go of before the board it wanted turned out busy.
- **A claim never loses a pin, and an owner is never left without the board that holds its pins by mending.**
  Every step of an operation over two boards is a conditional write of its own, in the order given below.
- **An agent is not given a second board because one could not be read.** When the storage fails to read a
  board file while a store looks for the board of an agent, the call fails. `list` leaves such a board out.
- **`onChange` reports a change after its write has landed**, once, however many tries it took. A handler that
  throws fails nothing; the error goes to the log.

### States in between

No write covers two files, so these can be seen for a moment, or until the next `Store.open` when a process died
at that point:

- **An agent between two boards.** An agent owns one board, so it lets go before it takes (claim, transfer,
  `setOwner`): first its own empty board is deleted, then its marker names the board to take, then that board is
  written with the new owner. A board with pins is never let go: the move is refused. Stopped in between, the
  agent owns no board and the other board has the owner it had. Nothing needs mending; the move can be made
  again. For up to five seconds a first pin of that agent waits for the board the marker names, and is refused
  as busy if it does not come.
- **A marker without its board.** The first pin of an agent writes the marker, then the board. Others that want
  the board of that agent wait for it while the marker is younger than five seconds. After that they take the
  maker for dead and make a board themselves.
- **Two boards of one owner.** This takes a process that stalled between two writes for longer than those five
  seconds, or one that died in a claim of the Go core. Mending runs at `Store.open` and whenever a store looks
  up the board of an agent by reading every board. The board made first keeps the owner, the lower ID among
  boards of one second. (It was: a board with pins before an empty one, then the one changed last. Those
  change while menders run, and two menders could each keep the board the other gave up.) An empty board that
  loses is deleted. One with pins is left without an owner, with its pins, for anyone to claim, also when the
  board that won is empty.
- **A pin whose image is not there yet.** The image gets its name after the board is written, since the ID and
  the revision of the pin are known only then. Until then `attachment` answers 404. If the process dies in
  between, it stays that way. If storing fails, the call fails with an error that says the pin is on the board.
- **A board that is gone while its images and answer files are still there**, in the middle of a delete.
- **An answer that left the board and is not handed over yet.** The board is saved without the answer before
  the answer is returned or its file is written, as in the Go core. A process that dies there has lost the answer
  of a `board_take`. After a `flush` it is still among the flushed pins, and `unflush` puts it back.

### Not guaranteed

- **A storage whose versions repeat can lose an update.** A version made from a time stamp repeats when two
  writes fall into one tick of a coarse clock, and a write computed from the earlier text then passes. The
  library can't see that. The versions of `node/storage.ts` repeat only for the same text, which is harmless.
- **Durability is the storage's.** The library asks for a write and takes `ok: true` as done. `node/storage.ts`
  syncs the file before the rename and does not sync the directory.
- **Changes by other processes are not reported.** `onChange` fires for the changes of its own store only. A host
  that shows a board another process may change reads it again (`list`, `get`) when it has reason to.
- **`list` is no snapshot.** It reads the board files one after the other, so it may show a board from before a
  change next to one from after it. A board the storage can't read, or that holds no Board JSON, is left out
  with a line in the log.
- **A busy board refuses.** Ten writers that keep beating one caller make that call fail with 409. The caller
  tries again.
- **One process delivers a board at a time.** A board keeps the pins of the latest flush only. When two
  processes flush one board and the earlier send fails, the `unflush` for it finds nothing to put back. The host
  decides which process delivers.
- **A Go core on the same directory at the same time is not supported.** It keeps the boards in memory and
  writes them back whole, without a condition. Stop it first.

## Tests

```sh
npm ci
npm run typecheck   # src/ without Node types, then the tests with them
npm test
```

- `tests/store.test.ts` ports `internal/pinboard/store_test.go` of the Go core case by case, each test under the
  name of the Go test.
- `tests/tools.test.ts` and `tests/guidance.test.ts` port the tests of `internal/server/server_test.go` of the Go
  core that test boards, tools and guidance. Both Go files are in the git history up to v0.3.0.
- `tests/shared.test.ts` runs several stores on one directory over the Node storage.
- `tests/adversarial.test.ts` runs four stores at once against `tests/memory-storage.ts`, a storage in memory
  that lets one call through at a time in an order a seed gives, refuses conditional writes at random and, for
  every fourth seed, fails calls. Over 1,000 seeds the stores pin, update, answer, take, remove, claim and
  transfer on shared boards, while time moves, stores open in the middle and, for every third seed, two boards
  of one owner are there from the start and the user empties one. Afterwards every acknowledged pin is on one
  board unless it was removed or its answer taken, and that board has an owner; an agent that never hands its
  board on owns exactly one, with its pins; no pin ID was given twice; every answer was handed over at most once
  and none is lost; each owner has one board after an open; and no scratch file, marker or unheld image is left.
- `tests/contract.test.ts` covers the edges: a busy board, failures of the storage, the clean-up, odd input.
- `tests/frame.test.ts` and `tests/node-storage.test.ts` test the frame and the Node storage.
- `tests/go-compat.test.ts` runs the calls of `tests/fixtures/scenario.json` and compares every answer and every
  file left with what a Go core gave (`tests/fixtures/go/`). The core is gone from the repository, so these
  fixtures are frozen and can't be made again. The few texts the library has reworded since are listed in
  `tests/go-fixtures.ts` and put into the fixtures before the comparison.
