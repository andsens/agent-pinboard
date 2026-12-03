// The store keeps every board in a file of its own under <state>/boards (docs/contracts.md section 3) and holds
// the rules for answers, the queue, flush, rephrase, claim and transfer.
//
// The Go core held every board in memory behind one mutex, in the one process that served a state directory.
// Here several processes may share a state directory and none of them can keep the others out, so the store
// keeps no board in memory and takes no lock. Every change reads a board with its version, changes it and writes
// it back on the condition that the version still holds, and starts over when it does not. README.md says what
// that guarantees and what the storage must give for it.
import { answerFileText, flushText, head, holds, large } from "./flush";
import { decodeAttachments, decodeBoard, decodeFlushed, decodeReply, encodeBoard, normalBoard } from "./json";
import type { DirEntry, Storage } from "./storage";
import { SCRATCH_STALE_MS, scratchName, scratchTime } from "./storage";
import { BoardError, capText, checksum, conflict, goTrim, invalid, notFound, oneLine, utf8Length } from "./text";
import type {
  AnswerFile,
  AnswerOut,
  Attachment,
  Board,
  BoardSummary,
  ClaimResult,
  Content,
  FlushResult,
  Pin,
  PinBrief,
  ReadResult,
  Reply,
  ReplyInput,
  TakeResult,
} from "./types";
import { CAPS } from "./types";
import { contentFields, optionOf, parseContent, validateContent, validateReply } from "./validate";

export interface StoreOptions {
  /** The current time as RFC 3339 in UTC, in whole seconds. */
  now?: () => string;
  /** A number from 0 up to 1, for board IDs, the names of scratch files and the pause between tries. */
  random?: () => number;
  /** The current time in milliseconds, for the age of scratch files. Date.now when left out. */
  clock?: () => number;
  /**
   * Waits between the tries of a change that lost to another writer. The timer of the host when left out; on a
   * host without one, open fails unless this is given.
   */
  sleep?: (ms: number) => Promise<void>;
  /** Takes the lines the Go core wrote to the log. */
  log?: (line: string) => void;
  /**
   * Called after every change this store made to a board, once its write has landed, with `list` set when a
   * board was created, deleted, renamed or changed owner. Changes other processes make are not reported. What
   * the handler throws goes to the log.
   */
  onChange?: (board: string, list: boolean) => void;
  /** The path separator of the host, which also says how an absolute path looks: "/" when left out. */
  sep?: string;
}

const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";
const CONTENT_KEYS = [
  "summary",
  "detail",
  "links",
  "options",
  "multiple",
  "maxChoices",
  "badge",
  "attachments",
  "command",
  "paste",
  "warning",
  "source",
] as const;

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function contentOf(p: Content): Content {
  const out: Content = { summary: p.summary };
  for (const k of CONTENT_KEYS) {
    if (p[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = clone(p[k]);
  }
  return out;
}

function setContent(p: Pin, c: Content): void {
  const target = p as unknown as Record<string, unknown>;
  for (const k of CONTENT_KEYS) delete target[k];
  Object.assign(p, c);
}

function pinNumber(id: string): number {
  const m = /^p?([+-]?\d+)$/.exec(id);
  return m ? Number(m[1]) : 0;
}

function findPin(b: Board, id: string): Pin | undefined {
  return b.pins.find((p) => p.id === id);
}

/** Puts a pin on the board in its place by ID, so board order stays the order of the IDs. */
function insertByID(b: Board, p: Pin): void {
  let i = b.pins.length;
  while (i > 0 && pinNumber((b.pins[i - 1] as Pin).id) > pinNumber(p.id)) i--;
  b.pins.splice(i, 0, p);
}

/** Drops a pin from the dismissed status pins of a board. */
function undismiss(b: Board, id: string): boolean {
  const i = b.dismissed?.findIndex((p) => p.id === id) ?? -1;
  if (i < 0) return false;
  b.dismissed?.splice(i, 1);
  return true;
}

/** Drops pins from those the latest flush took, so an unflush leaves them alone. */
function unflushable(b: Board, ids: readonly string[]): void {
  if (b.flushed) b.flushed = b.flushed.filter((p) => !ids.includes(p.id));
}

/**
 * The label of an option of a pin, looked up in the wording before when an update took the option away after the
 * user picked it; empty when neither has it.
 */
function optionLabel(p: Pin, id: string): string {
  return optionOf(p, id)?.label ?? p.previous?.options?.find((o) => o.id === id)?.label ?? "";
}

function answerOut(p: Pin): AnswerOut {
  const a = p.answer as Reply;
  const out: AnswerOut = {
    pin: p.id,
    kind: p.kind,
    summary: p.summary,
    action: a.action ?? "",
    revision: a.revision,
    pinRevision: p.revision,
  };
  if (a.choice) {
    out.choice = a.choice;
    const label = optionLabel(p, a.choice);
    if (label) out.label = label;
  }
  if (a.choices?.length) {
    out.choices = [...a.choices];
    out.labels = a.choices.map((id) => optionLabel(p, id));
  }
  if (a.text) out.text = a.text;
  if (a.output) out.output = a.output;
  if (p.source) out.source = clone(p.source);
  return out;
}

function fixRevision(p: Pin, r: Reply): void {
  if (!r.revision) r.revision = p.revision;
  if (r.revision < 1 || r.revision > p.revision) throw invalid(`revision: between 1 and ${p.revision}`);
}

/** Absolute in the flavour of the host: the one with `\\` as separator names drives and shares. */
function isAbsolute(path: string, sep: string): boolean {
  return sep === "\\" ? /^([A-Za-z]:[\\/]|\\\\)/.test(path) : path.startsWith("/");
}

/** The content type of a PNG, JPEG, WebP or GIF by its first bytes, as the Go core told them apart. */
export function imageType(data: Uint8Array): string | null {
  const starts = (sig: readonly number[], at = 0): boolean => sig.every((b, i) => data[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || starts([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50, 0x56, 0x50], 8)) return "image/webp";
  return null;
}

/** Board IDs become file names, and a caller may send any text as one: only the shape the store makes is one. */
const BOARD_ID = /^b-[0-9a-z]{6}$/;

const all = (): boolean => true;

/** A board as read, with the version its conditional write takes. */
interface Entry {
  board: Board;
  version: number;
}

/** What a change computes on a board just read: the result, and whether the board is to be written. */
interface Step<T> {
  result: T;
  save: boolean;
  /** The change shows in the list of boards: a board was created, deleted, renamed or changed owner. */
  list?: boolean;
}

/** Thrown inside the store when the board of an agent is gone or has another owner: the lookup starts over. */
const MOVED = Symbol("moved");

/** How often a change is tried before the board counts as busy, and how often an owner is looked up anew. */
const TRIES = 10;
const LOOKUPS = 4;
/** A marker younger than this names a board that is being made or taken: others wait for it. */
const MARKER_FRESH_MS = 5000;
/** One read of the storage may be limited; an image is read in parts of this size. */
const CHUNK = 1 << 22;

/** A failure of the storage where the failures around it are refusals of the input. */
class StorageFailure extends Error {}

function text(v: unknown, name: string): string {
  if (typeof v !== "string") throw invalid(`${name}: takes a string`);
  return v;
}

function texts(v: unknown, name: string): string[] {
  if (!Array.isArray(v)) throw invalid(`${name}: takes a list`);
  return v.map((x, i) => text(x, `${name}[${i}]`));
}

function busy(what: string): BoardError {
  return conflict(`${what} is busy: other writers kept changing it; try again`);
}

export class Store {
  /** See StoreOptions; a host or a test may replace them. */
  onChange: ((board: string, list: boolean) => void) | undefined;
  now: () => string;

  private readonly storage: Storage;
  private readonly sep: string;
  private readonly dir: string;
  private readonly answers: string;
  private readonly owners: string;
  private readonly random: () => number;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  /** The board each agent owned when last looked up: a hint, checked against the file before it is used. */
  private readonly owned = new Map<string, string>();
  /** Boards this store made and has not reported yet: the first change to one reports it as new. */
  private readonly fresh = new Set<string>();

  private constructor(storage: Storage, state: string, options: StoreOptions) {
    this.storage = storage;
    this.sep = options.sep ?? "/";
    this.dir = this.join(state, "boards");
    this.answers = this.join(state, "answers");
    this.owners = this.join(state, "owners");
    this.now = options.now ?? (() => new Date().toISOString().slice(0, 19) + "Z");
    this.random = options.random ?? Math.random;
    this.clock = options.clock ?? Date.now;
    this.log = options.log ?? (() => {});
    this.onChange = options.onChange;
    const timer = (globalThis as { setTimeout?: (fn: () => void, ms: number) => unknown }).setTimeout;
    if (!options.sleep && !timer) {
      // a retry without a pause would spin against the writer it lost to
      throw new Error("pinboard: this host has no timer; give the store a sleep function in its options");
    }
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((done) => timer?.(done, ms)));
  }

  /**
   * Opens the store on a state directory and clears what a process that died left there: two boards of one owner
   * (a claim stopped half way), scratch files older than a minute, and images no pin holds. `state` is an
   * absolute path: agents get the paths of answer files under it. Nothing is written when there is nothing to
   * clear.
   */
  static async open(storage: Storage, state: string, options: StoreOptions = {}): Promise<Store> {
    const s = new Store(storage, text(state, "state"), options);
    await s.oneBoardPerOwner();
    await s.cleanUp();
    return s;
  }

  // ---- paths and files ----

  private join(...parts: string[]): string {
    return parts.join(this.sep);
  }

  private boardFile(id: string): string {
    return this.join(this.dir, id + ".json");
  }

  private imageDir(id: string): string {
    return this.join(this.dir, id);
  }

  /** The file of the answer of a pin at a revision. */
  private answerPath(board: string, pin: string, revision: number): string {
    return this.join(this.answers, board, `${pin}-r${revision}.txt`);
  }

  private newId(): string {
    let id = "b-";
    for (let i = 0; i < 6; i++) id += ID_CHARS[Math.floor(this.random() * ID_CHARS.length) % ID_CHARS.length];
    return id;
  }

  /** A short pause before try `n` + 2, longer each time and never the same for two writers. */
  private pause(n: number): Promise<void> {
    return this.sleep(Math.round(Math.min(20 * 2 ** n, 250) * (0.5 + this.random())));
  }

  /** A handler that throws must not fail a call whose write has landed. */
  private notify(id: string, list: boolean): void {
    try {
      this.onChange?.(id, list);
    } catch (e) {
      this.log(`pinboard: the change handler threw for board ${id}: ${message(e)}`);
    }
  }

  /** Removes a file that may be gone already; a failure goes to the log, since nothing depends on it. */
  private async discard(path: string): Promise<void> {
    try {
      await this.storage.remove(path);
    } catch (e) {
      this.log(`pinboard: removing ${path}: ${message(e)}`);
    }
  }

  /** Removes the files of a directory. The directory stays: the storage has no call that removes one. */
  private async empty(dir: string): Promise<void> {
    try {
      for (const e of (await this.storage.list(dir)) ?? []) {
        if (e.kind !== "dir") await this.discard(this.join(dir, e.name));
      }
    } catch (e) {
      this.log(`pinboard: clearing ${dir}: ${message(e)}`);
    }
  }

  // ---- reading boards ----

  private parse(id: string, content: string): Board | null {
    try {
      const b = decodeBoard(content);
      if (b.id === id) return b;
      this.log(`pinboard: skipping ${this.boardFile(id)}: it holds board ${JSON.stringify(b.id)}`);
    } catch (e) {
      this.log(`pinboard: skipping ${this.boardFile(id)}: ${message(e)}`);
    }
    return null;
  }

  /**
   * A board by ID with its version. One that is no Board JSON counts as no board, with a line in the log. A file
   * the storage can't read fails the call, or with `quiet` (a scan) is skipped the same way.
   */
  private async entry(id: string, quiet = false): Promise<Entry | null> {
    if (!BOARD_ID.test(id)) return null;
    try {
      const got = await this.storage.read(this.boardFile(id));
      const board = got ? this.parse(id, got.text) : null;
      return got && board ? { board, version: got.version } : null;
    } catch (e) {
      if (!quiet) throw e;
      this.log(`pinboard: skipping ${this.boardFile(id)}: ${message(e)}`);
      return null;
    }
  }

  private async loadAll(unread?: string[]): Promise<Entry[]> {
    const out: Entry[] = [];
    for (const e of (await this.storage.list(this.dir)) ?? []) {
      if (!e.name.endsWith(".json")) continue;
      const id = e.name.slice(0, -".json".length);
      if (!BOARD_ID.test(id)) {
        this.log(`pinboard: skipping ${this.boardFile(id)}: the name is no board ID`);
        continue;
      }
      try {
        const got = await this.entry(id);
        if (got) out.push(got);
      } catch (e) {
        this.log(`pinboard: skipping ${this.boardFile(id)}: ${message(e)}`);
        unread?.push(id);
      }
    }
    return out;
  }

  /** The text of a board ID in a message: a caller may have sent any length. */
  private noBoard(id: string): BoardError {
    return notFound(`no board ${id.length > 40 ? id.slice(0, 40) + "…" : id}`);
  }

  // ---- changing boards ----

  /**
   * One change to one board: read it, let `fn` change it, and write it on the condition that nobody wrote in
   * between; when somebody did, start over from the read. `fn` runs once per try on a board just read, so it
   * changes nothing but that board. With `agent`, the board must still be owned by that agent, else MOVED is
   * thrown. After TRIES lost races the board is busy, which is a refusal: nothing changed.
   */
  private change<T>(id: string, fn: (b: Board) => Step<T>, agent?: string): Promise<T> {
    // The changes this store makes to one board take turns, so that they race only with other stores: a host
    // of one process then never loses a race against itself, however many calls arrive at once.
    const before = this.turns.get(id) ?? Promise.resolve();
    const mine = before.then(() => this.changeNow(id, fn, agent));
    const done = mine.then(
      () => undefined,
      () => undefined,
    );
    this.turns.set(id, done);
    void done.then(() => {
      if (this.turns.get(id) === done) this.turns.delete(id);
    });
    return mine;
  }

  private readonly turns = new Map<string, Promise<void>>();

  private async changeNow<T>(id: string, fn: (b: Board) => Step<T>, agent?: string): Promise<T> {
    for (let i = 0; i < TRIES; i++) {
      if (i > 0) await this.pause(i - 1);
      const got = await this.entry(id);
      if (!got) throw agent === undefined ? this.noBoard(id) : MOVED;
      const b = got.board;
      if (agent !== undefined && (b.owner ?? "") !== agent) throw MOVED;
      const step = fn(b);
      if (!step.save) return step.result;
      b.updatedAt = this.now();
      let ok: boolean;
      try {
        ok = (await this.storage.write(this.boardFile(id), encodeBoard(b), { ifVersion: got.version })).ok;
      } catch (e) {
        throw new Error(`saving board ${id}: ${message(e)}`);
      }
      if (ok) {
        const made = this.fresh.delete(id);
        this.notify(id, made || (step.list ?? false));
        return step.result;
      }
    }
    throw busy(`board ${id}`);
  }

  /** The ID of the board an agent owns, by the hint or by reading every board; null when it owns none. */
  private async ownerId(agent: string): Promise<string | null> {
    const hint = this.owned.get(agent);
    if (hint !== undefined) return hint;
    const unread: string[] = [];
    const mine = (await this.loadAll(unread)).filter((e) => e.board.owner === agent);
    const first = mine[0];
    if (!first) {
      // a board that can't be read now may be the board of the agent: making another would leave two
      if (unread[0] !== undefined) throw new Error(`reading board ${unread[0]} failed, so the board of ${agent} is not known`);
      return null;
    }
    const keeper = mine.length === 1 ? first : await this.mend(agent, mine);
    this.owned.set(agent, keeper.board.id);
    return keeper.board.id;
  }

  /** The board an agent owns as it is now; null when it owns none. */
  private async owning(agent: string): Promise<Entry | null> {
    for (let i = 0; i < LOOKUPS; i++) {
      const id = await this.ownerId(agent);
      if (id === null) return null;
      const got = await this.entry(id, true);
      if (got && got.board.owner === agent) return got;
      this.owned.delete(agent);
    }
    throw busy(`the board of ${agent}`);
  }

  /**
   * One change to the board of an agent. When the agent owns none, `none` says what happens: it gives the ID of
   * a board made for the agent, or the result of the call, or throws.
   */
  private async changeOwned<T>(
    agent: string,
    fn: (b: Board) => Step<T>,
    none: () => Promise<{ board: string } | { result: T }>,
  ): Promise<T> {
    for (let i = 0; i < LOOKUPS; i++) {
      let id = await this.ownerId(agent);
      if (id === null) {
        const made = await none();
        if ("result" in made) return made.result;
        id = made.board;
      }
      try {
        return await this.change(id, fn, agent);
      } catch (e) {
        if (e !== MOVED) throw e;
        // the board went to another agent or was deleted since the lookup
        this.owned.delete(agent);
      }
    }
    throw busy(`the board of ${agent}`);
  }

  private readonly noBoardOf = (): Promise<never> =>
    Promise.reject(notFound("you own no board; pin something or claim one with board_claim"));

  /** The marker of an agent: the board being made or taken for it, and when. */
  private async marker(agent: string): Promise<{ path: string; id: string; fresh: boolean; version: number }> {
    const path = this.join(this.owners, checksum(agent));
    const m = await this.storage.read(path);
    const [id = "", at = ""] = (m?.text ?? "").trim().split(" ");
    const fresh = this.clock() - Number(at) < MARKER_FRESH_MS;
    return { path, id: BOARD_ID.test(id) ? id : "", fresh, version: m?.version ?? 0 };
  }

  /**
   * Takes the marker of an agent away once the board it names has left the agent, so the next first pin of the
   * agent does not wait for that board. Never before: while the agent owns the board, the marker is what tells a
   * caller that looked for the board too early. A failure only costs that wait.
   */
  private async unmark(agent: string, id: string): Promise<void> {
    if (!agent) return;
    try {
      const m = await this.marker(agent);
      if (m.id === id) await this.storage.remove(m.path, { ifVersion: m.version });
    } catch (e) {
      this.log(`pinboard: clearing the marker of ${agent}: ${message(e)}`);
    }
  }

  /**
   * Makes the board of an agent that owns none. Two calls at once, in one process or in two, must end with one
   * board, so the agent has a marker file of its own (`owners/<hash>`) that names the board being made or taken
   * for it. A caller that finds a marker uses the board it names once that board is owned by the agent, and
   * waits while the marker is fresh and the board is not: its maker is between the two writes. A caller that
   * finds no marker, or one older than MARKER_FRESH_MS without such a board, writes a fresh ID in the marker
   * and makes that board. It then reads the marker again and takes its board back when the marker was replaced,
   * which happens only to a maker that stalled for longer than a marker stays fresh. Nobody makes a board another
   * caller named, so a deleted board never comes back under its ID.
   */
  private async createFor(agent: string): Promise<{ board: string }> {
    for (let i = 0; i < TRIES; i++) {
      if (i > 0) await this.pause(i - 1);
      const m = await this.marker(agent);
      if (m.id) {
        if ((await this.entry(m.id, true))?.board.owner === agent) {
          this.owned.set(agent, m.id);
          return { board: m.id };
        }
        if (m.fresh) continue;
      }
      const id = this.newId();
      if (!(await this.storage.write(m.path, `${id} ${this.clock()}\n`, { ifVersion: m.version })).ok) continue;
      const t = this.now();
      const b: Board = { id, owner: agent, createdAt: t, updatedAt: t, lastPin: 0, pins: [] };
      let made: { ok: boolean; version: number };
      try {
        made = await this.storage.write(this.boardFile(id), encodeBoard(b), { ifVersion: 0 });
      } catch (e) {
        // no board is coming: nobody need wait for it
        await this.unmark(agent, id);
        throw new Error(`saving board ${id}: ${message(e)}`);
      }
      // a random ID that came twice names the board of somebody else: the next round replaces the marker
      if (!made.ok) continue;
      if ((await this.marker(agent)).id !== id) {
        // unless somebody uses the board by now, it goes
        if (await this.storage.remove(this.boardFile(id), { ifVersion: made.version })) continue;
      }
      this.fresh.add(id);
      this.owned.set(agent, id);
      return { board: id };
    }
    throw busy(`the board of ${agent}`);
  }

  /**
   * Names a board in the marker of an agent before the agent takes it over, so a first pin of the agent at the
   * same time waits for the board and makes none. Gives false when the agent turns out to own a board.
   */
  private async reserve(agent: string, id: string): Promise<boolean> {
    for (let i = 0; i < TRIES; i++) {
      if (i > 0) await this.pause(i - 1);
      const m = await this.marker(agent);
      if (m.id === id && m.fresh) return true;
      if (m.id && m.id !== id) {
        if ((await this.entry(m.id, true))?.board.owner === agent) return false;
        // a board is being made or taken for the agent
        if (m.fresh) continue;
      }
      if ((await this.storage.write(m.path, `${id} ${this.clock()}\n`, { ifVersion: m.version })).ok) return true;
    }
    throw busy(`the board of ${agent}`);
  }

  /**
   * Mends two boards of one owner, which only a process that died half way or stalled for seconds leaves. The
   * board made first keeps the owner, the lower ID among boards of one second. Both never change, so every
   * mender keeps the same board and none touches it, whatever happens to the pins meanwhile. An empty board that
   * loses is deleted with its answer files kept; one with pins is saved without the owner. Each step holds only
   * while the board is as it was read, so a board somebody changed meanwhile is left for the next time.
   */
  private async mend(owner: string, boards: Entry[]): Promise<Entry> {
    boards.sort(
      ({ board: a }, { board: b }) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const keeper = boards[0] as Entry;
    for (const { board: b, version } of boards.slice(1)) {
      const file = this.boardFile(b.id);
      try {
        if (b.pins.length === 0) {
          if (await this.storage.remove(file, { ifVersion: version })) {
            await this.unmark(owner, b.id);
            this.log(`pinboard: deleted board ${b.id}: ${owner} owns board ${keeper.board.id} and this empty one was left`);
            await this.empty(this.imageDir(b.id));
            this.notify(b.id, true);
          }
          continue;
        }
      } catch (e) {
        this.log(`pinboard: deleting board ${b.id}: ${message(e)}`);
      }
      delete b.owner;
      try {
        if ((await this.storage.write(file, encodeBoard(b), { ifVersion: version })).ok) {
          await this.unmark(owner, b.id);
          this.log(`pinboard: board ${b.id} has no owner now: ${owner} owns board ${keeper.board.id} too`);
          this.notify(b.id, true);
        }
      } catch (e) {
        this.log(`pinboard: saving board ${b.id} without its owner: ${message(e)}`);
      }
    }
    return keeper;
  }

  private async oneBoardPerOwner(): Promise<void> {
    const byOwner = new Map<string, Entry[]>();
    for (const e of await this.loadAll()) {
      if (!e.board.owner) continue;
      const list = byOwner.get(e.board.owner) ?? [];
      list.push(e);
      byOwner.set(e.board.owner, list);
    }
    for (const [owner, boards] of byOwner) {
      if (boards.length > 1) await this.mend(owner, boards);
    }
  }

  /**
   * The one clean-up rule, run at open. A scratch file (storage.ts: staged images, temporary files of a storage)
   * and an owner marker carry their time, and one older than a minute is removed: no operation runs that long,
   * so it is from a process that died. An image file no pin of its board holds is removed too.
   */
  private async cleanUp(): Promise<void> {
    const stale = (name: string): boolean => {
      const t = scratchTime(name);
      return t !== null && this.clock() - t > SCRATCH_STALE_MS;
    };
    const sweep = async (dir: string, each?: (e: DirEntry) => Promise<void>): Promise<void> => {
      try {
        for (const e of (await this.storage.list(dir)) ?? []) {
          if (e.kind === "dir") await each?.(e);
          else if (stale(e.name)) await this.discard(this.join(dir, e.name));
        }
      } catch (e) {
        this.log(`pinboard: clearing ${dir}: ${message(e)}`);
      }
    };
    await sweep(this.dir, async (e) => {
      await sweep(this.imageDir(e.name));
      await this.gcImages(e.name);
    });
    await sweep(this.answers, (e) => sweep(this.join(this.answers, e.name)));
    let markers: DirEntry[] = [];
    try {
      markers = (await this.storage.list(this.owners)) ?? [];
    } catch (e) {
      this.log(`pinboard: clearing ${this.owners}: ${message(e)}`);
    }
    // One marker at a time: a marker the storage can't read must not keep the ones after it from being cleared.
    for (const e of markers) {
      const path = this.join(this.owners, e.name);
      try {
        const m = await this.storage.read(path);
        const at = Number((m?.text ?? "").trim().split(" ")[1]);
        if (m && !(this.clock() - at <= SCRATCH_STALE_MS)) await this.storage.remove(path, { ifVersion: m.version });
      } catch (err) {
        this.log(`pinboard: clearing ${path}: ${message(err)}`);
      }
    }
  }

  // ---- images ----

  /**
   * Takes in the image files of fresh attachments (those with a path): each is copied to a scratch file, and the
   * copy is checked for size and kind, so what is checked is what is kept. Gives the scratch file of each
   * attachment and sets `size` in place of `path`. An image may be larger than one read of the storage takes, so
   * it is copied whole and only its first bytes are read.
   */
  private async stageImages(atts: Attachment[]): Promise<(string | undefined)[]> {
    const staged: (string | undefined)[] = [];
    try {
      for (const [i, a] of atts.entries()) {
        staged.push(undefined);
        if (a.type !== "image" || !a.path) continue;
        const f = `attachments[${i}].path`;
        if (!isAbsolute(a.path, this.sep)) throw invalid(`${f}: an absolute path`);
        const stage = this.join(this.dir, scratchName("image", this.clock(), this.random));
        try {
          // a device or a pipe has no size to check and may never end
          const source = await this.storage.stat(a.path);
          if (!source) throw new Error("no such file");
          if (source.kind !== "file") throw invalid(`${f}: a regular file`);
          if (source.size > CAPS.imageBytes) throw invalid(`${f}: at most ${CAPS.imageBytes} bytes`);
          staged[i] = stage;
          try {
            await this.storage.copy(a.path, stage);
          } catch (e) {
            // a source that can't be read is the caller's mistake; a copy that can't be written is not
            await this.storage.readBytes(a.path, { offset: 0, length: 16 });
            throw new StorageFailure(`storing ${f}: ${message(e)}`);
          }
          const copy = await this.storage.stat(stage);
          if (!copy) throw new Error("no such file");
          if (copy.size > CAPS.imageBytes) throw invalid(`${f}: at most ${CAPS.imageBytes} bytes`);
          const head = await this.storage.readBytes(stage, { offset: 0, length: 16 });
          if (!head || !imageType(head)) throw invalid(`${f}: a PNG, JPEG, WebP or GIF file`);
          delete a.path;
          a.size = copy.size;
        } catch (e) {
          throw e instanceof BoardError || e instanceof StorageFailure ? e : invalid(`${f}: ${message(e)}`);
        }
      }
    } catch (e) {
      await this.unstage(staged);
      throw e;
    }
    return staged;
  }

  private async unstage(staged: readonly (string | undefined)[]): Promise<void> {
    for (const stage of staged) {
      if (stage !== undefined) await this.discard(stage);
    }
  }

  /**
   * Puts staged images in their place once the board that names them is written: <board>/<pin>.<n>.r<revision>.
   * A revision of a pin is written once, so no two writers place a file under one name, in whatever order they
   * get to it.
   */
  private async placeImages(
    board: string,
    pin: string,
    revision: number,
    staged: readonly (string | undefined)[],
  ): Promise<void> {
    try {
      for (const [i, stage] of staged.entries()) {
        if (stage === undefined) continue;
        await this.storage.copy(stage, this.join(this.imageDir(board), `${pin}.${i}.r${revision}`));
      }
    } catch (e) {
      // the board is written and can't be taken back: the caller learns what is there and what is missing
      throw new Error(`pin ${pin} is on board ${board}, but storing its image failed: ${message(e)}`);
    }
  }

  /**
   * The image files beside a board by pin and attachment, each list with the latest revision first. A file of
   * the Go core has no revision in its name and counts as the earliest.
   */
  private async imageFiles(id: string): Promise<Map<string, { name: string; revision: number }[]>> {
    const out = new Map<string, { name: string; revision: number }[]>();
    for (const f of (await this.storage.list(this.imageDir(id))) ?? []) {
      const m = /^(.+?)\.(\d+)(?:\.r(\d+))?$/.exec(f.name);
      if (!m || f.kind === "dir") continue;
      const key = `${m[1]}.${m[2]}`;
      out.set(key, [...(out.get(key) ?? []), { name: f.name, revision: Number(m[3] ?? 0) }]);
    }
    for (const files of out.values()) files.sort((a, b) => b.revision - a.revision);
    return out;
  }

  /**
   * Removes every image file beside a board that no pin on the board or among the flushed ones holds: those of
   * pins that left and of earlier revisions. The files are listed before the board is read. An image is placed
   * after its board is written, so the board read here is at least as new as every file in the listing: the
   * latest file listed for an attachment is never one that a later revision replaced, and a file placed after
   * the listing is not touched. Scratch files and other names are left alone.
   */
  private async gcImages(id: string): Promise<void> {
    try {
      const files = await this.imageFiles(id);
      if (files.size === 0) return;
      const b = (await this.entry(id, true))?.board;
      const held = new Set<string>();
      for (const p of [...(b?.pins ?? []), ...(b?.flushed ?? [])]) {
        (p.attachments ?? []).forEach((a, i) => {
          if (a.type === "image") held.add(`${p.id}.${i}`);
        });
      }
      for (const [key, list] of files) {
        for (const f of held.has(key) ? list.slice(1) : list) await this.storage.remove(this.join(this.imageDir(id), f.name));
      }
    } catch (e) {
      this.log(`pinboard: clearing the images of board ${id}: ${message(e)}`);
    }
  }

  /**
   * The path of the stored image of attachment `n` of a pin: the latest file of that attachment with the size
   * the board has for it. The size tells the image apart from that of an earlier revision while the new one is
   * on its way.
   */
  async attachmentFile(board: string, pin: string, n: number): Promise<string> {
    const got = await this.entry(text(board, "board"));
    if (!got) throw this.noBoard(board);
    const p = findPin(got.board, text(pin, "pin"));
    if (!p) throw notFound(`no pin ${pin} on board ${board}`);
    const a = Number.isInteger(n) && n >= 0 ? p.attachments?.[n] : undefined;
    if (a?.type !== "image") throw notFound(`pin ${pin} has no image attachment ${String(n)}`);
    for (const f of (await this.imageFiles(board)).get(`${pin}.${n}`) ?? []) {
      const file = this.join(this.imageDir(board), f.name);
      if (f.revision <= p.revision && (a.size === undefined || (await this.storage.stat(file))?.size === a.size)) return file;
    }
    throw notFound("no such attachment");
  }

  /** The stored image of attachment `n` of a pin, with its content type. */
  async attachment(board: string, pin: string, n: number): Promise<{ type: string; data: Uint8Array }> {
    const file = await this.attachmentFile(board, pin, n);
    const size = (await this.storage.stat(file))?.size;
    if (size === undefined) throw notFound("no such attachment");
    const data = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += CHUNK) {
      const part = await this.storage.readBytes(file, { offset, length: Math.min(CHUNK, size - offset) });
      if (!part) throw notFound("no such attachment");
      data.set(part.subarray(0, size - offset), offset);
    }
    return { type: imageType(data) ?? "application/octet-stream", data };
  }

  // ---- what the host shows ----

  /** Every board, newest update first. */
  async list(): Promise<BoardSummary[]> {
    const boards = (await this.loadAll()).map((e) => e.board);
    boards.sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return boards.map((b) => {
      let queued = 0;
      let unseen = 0;
      let answeredAt: string | undefined;
      for (const p of b.pins) {
        if (!p.answer) {
          if (p.changed || p.unseen) unseen++;
          continue;
        }
        queued++;
        const at = p.answer.at;
        if (at && (answeredAt === undefined || Date.parse(at) > Date.parse(answeredAt))) answeredAt = at;
      }
      const out = { id: b.id } as BoardSummary;
      if (b.owner) out.owner = b.owner;
      if (b.name) out.name = b.name;
      out.pins = b.pins.length;
      out.queued = queued;
      out.unseen = unseen;
      out.updatedAt = b.updatedAt;
      if (answeredAt !== undefined) out.answeredAt = answeredAt;
      return out;
    });
  }

  /** A board as a host shows it: without the pins kept for unflush. */
  async get(id: string): Promise<Board> {
    const got = await this.entry(text(id, "board"));
    if (!got) throw this.noBoard(id);
    return shown(got.board);
  }

  /** The ID of the board an agent owns, or "". */
  async ownedBy(agent: string): Promise<string> {
    if (text(agent, "agent") === "") return "";
    return (await this.owning(agent))?.board.id ?? "";
  }

  /** Removes a board with its file, attachments and answer files. */
  async delete(id: string): Promise<void> {
    text(id, "board");
    for (let i = 0; ; i++) {
      if (i === TRIES) throw busy(`board ${id}`);
      if (i > 0) await this.pause(i - 1);
      const got = await this.entry(id);
      if (!got) throw this.noBoard(id);
      let gone: boolean;
      try {
        gone = await this.storage.remove(this.boardFile(id), { ifVersion: got.version });
        if (gone) await this.unmark(got.board.owner ?? "", id);
      } catch (e) {
        throw new Error(`deleting board ${id}: ${message(e)}`);
      }
      if (!gone) continue;
      if (got.board.owner && this.owned.get(got.board.owner) === id) this.owned.delete(got.board.owner);
      break;
    }
    await this.empty(this.imageDir(id));
    await this.empty(this.join(this.answers, id));
    this.notify(id, true);
  }

  // ---- what agents do ----

  private agent(agent: unknown): string {
    if (text(agent, "agent") === "") throw invalid("agent: required");
    return agent as string;
  }

  /** Pins a content on the board of an agent, creating the board when the agent owns none. */
  async addPin(agent: string, kind: string, content: Content, name = ""): Promise<{ board: string; pin: string }> {
    this.agent(agent);
    text(kind, "kind");
    if (typeof content !== "object" || content === null) throw invalid("content: takes an object");
    let c: Content;
    try {
      c = contentOf(content);
      // a caller in plain JavaScript may send any value: the fields are read as a tool call would read them
      const allowed = contentFields(kind);
      parseContent(kind, Object.fromEntries(Object.entries(c).filter(([k]) => allowed.includes(k))), { summary: "" });
      validateContent(kind, c);
    } catch (e) {
      throw e instanceof BoardError ? e : invalid(`content: ${message(e)}`);
    }
    capText("name", text(name, "name"), CAPS.name);
    oneLine("name", name);
    const staged = await this.stageImages(c.attachments ?? []);
    try {
      const out = await this.changeOwned(
        agent,
        (b) => {
          b.lastPin++;
          const id = `p${b.lastPin}`;
          const now = this.now();
          const pin: Pin = { id, kind, ...clone(c), from: { agent }, createdAt: now, updatedAt: now, revision: 1 };
          if (name) pin.from.name = name;
          if (kind !== "status") pin.unseen = true;
          b.pins.push(pin);
          return { result: { board: b.id, pin: id }, save: true };
        },
        () => this.createFor(agent),
      );
      await this.placeImages(out.board, out.pin, 1, staged);
      return out;
    } finally {
      await this.unstage(staged);
    }
  }

  /**
   * Replaces the given content fields of a pin (pin_update). `stale` reports a draft or queued answer written
   * against an older revision. A status pin the user dismissed is pinned again with the new content, as a fresh
   * status in its place by ID, and `repinned` reports it.
   */
  async updatePin(
    agent: string,
    pin: string,
    fields: Record<string, unknown>,
  ): Promise<{ revision: number; stale: boolean; repinned: boolean }> {
    this.agent(agent);
    text(pin, "pin");
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw invalid("fields: takes an object");
    // fresh images come only with the attachments field; they are taken in ahead of the write, and a failure is
    // reported where the content is checked
    let fresh: Attachment[] = [];
    let staged: (string | undefined)[] = [];
    let imgError: unknown;
    if ("attachments" in fields) {
      try {
        fresh = decodeAttachments(fields.attachments, "attachments", true);
      } catch {
        // parseContent refuses it below, after the checks that come first
      }
      if (fresh.length <= CAPS.attachments) {
        try {
          staged = await this.stageImages(fresh);
        } catch (e) {
          imgError = e;
        }
      }
    }
    try {
      const out = await this.changeOwned(
        agent,
        (b) => {
          let p = findPin(b, pin);
          const repinned = !p;
          if (!p) {
            p = b.dismissed?.find((d) => d.id === pin);
            if (!p) throw notFound(`no pin ${pin} on board ${b.id}`);
          }
          if (p.kind === "critical") {
            throw invalid(
              `${pin} is a critical pin: only the user removes or changes a critical pin, by acknowledging it`,
            );
          }
          if (Object.keys(fields).length === 0) throw invalid("give at least one field to change");
          const c = contentOf(p);
          parseContent(p.kind, fields, c);
          validateContent(p.kind, c);
          if (imgError !== undefined) throw imgError;
          // the images taken in: their size in place of the path
          if (staged.length > 0 && c.attachments) c.attachments = clone(fresh);
          p.previous = { revision: p.revision, ...contentOf(p) };
          setContent(p, c);
          p.revision++;
          if (p.kind !== "status") p.changed = true;
          else delete p.changed;
          delete p.rephrase;
          p.updatedAt = this.now();
          if (repinned) {
            undismiss(b, pin);
            delete p.previous;
            p.createdAt = p.updatedAt;
            insertByID(b, p);
          }
          const d = p.draft;
          if (d) {
            if (d.choice && (p.multiple || !optionOf(p, d.choice))) delete d.choice;
            const keep: string[] = [];
            for (const id of d.choices ?? []) {
              if (p.multiple && optionOf(p, id) && (!p.maxChoices || keep.length < p.maxChoices)) keep.push(id);
            }
            if (keep.length > 0) d.choices = keep;
            else delete d.choices;
          }
          const revision = p.revision;
          const stale = (!!p.draft && p.draft.revision < revision) || (!!p.answer && p.answer.revision < revision);
          // the agent acted on the pin: an unflush no longer puts back what a flush took from it
          unflushable(b, [pin]);
          return { result: { board: b.id, revision, stale, repinned }, save: true };
        },
        this.noBoardOf,
      );
      try {
        await this.placeImages(out.board, pin, out.revision, staged);
      } finally {
        await this.gcImages(out.board);
      }
      return { revision: out.revision, stale: out.stale, repinned: out.repinned };
    } finally {
      await this.unstage(staged);
    }
  }

  /**
   * Retracts pins of the board of an agent (pin_remove), handing over their queued answers. A critical pin among
   * them refuses the whole call.
   */
  async removePins(
    agent: string,
    ids: readonly string[],
    reason = "",
  ): Promise<{ removed: string[]; answers: AnswerOut[]; missing: string[] }> {
    this.agent(agent);
    const pins = texts(ids, "pins");
    capText("reason", text(reason, "reason"), CAPS.reason);
    oneLine("reason", reason);
    if (pins.length === 0) throw invalid("pins: give at least one pin ID");
    const out = await this.changeOwned(
      agent,
      (b) => {
        for (const id of pins) {
          if (findPin(b, id)?.kind === "critical") {
            throw invalid(`${id} is a critical pin: only the user removes a critical pin, by acknowledging it`);
          }
        }
        const removed: string[] = [];
        const answers: AnswerOut[] = [];
        const missing: string[] = [];
        for (const id of pins) {
          const i = b.pins.findIndex((p) => p.id === id);
          const p = b.pins[i];
          if (!p) {
            // a status pin the user dismissed is already gone: removing it only forgets it
            if (undismiss(b, id)) removed.push(id);
            else missing.push(id);
            continue;
          }
          if (p.answer) answers.push(answerOut(p));
          b.pins.splice(i, 1);
          removed.push(id);
        }
        // what the agent removed can't come back through unflush
        unflushable(b, removed);
        return { result: { board: b.id, removed, answers, missing }, save: removed.length > 0 };
      },
      this.noBoardOf,
    );
    if (out.removed.length > 0) {
      this.log(`pinboard: ${agent} removed ${out.removed.join(" ")} from ${out.board}: ${reason}`);
      await this.gcImages(out.board);
    }
    return { removed: out.removed, answers: out.answers, missing: out.missing };
  }

  /**
   * Takes answers out of the queue of a board just read: those of pins for which `pick` is true, at most `limit`
   * of them when `limit` is above 0, in board order. Answered pins leave the board; a rephrase stays with
   * `rephrase` set. `flush` keeps what was taken in `flushed` for unflush. The answers are handed over once
   * because the board they left is written in one conditional write.
   */
  private takeFrom(b: Board, pick: (p: Pin) => boolean, limit: number, flush: boolean): AnswerOut[] {
    const answers: AnswerOut[] = [];
    const taken: Pin[] = [];
    const kept: Pin[] = [];
    const now = this.now();
    for (const p of b.pins) {
      if (!p.answer || !pick(p) || (limit > 0 && answers.length >= limit)) {
        kept.push(p);
        continue;
      }
      answers.push(answerOut(p));
      taken.push(clone(p));
      if (p.answer.action === "rephrase") {
        p.rephrase = { note: p.answer.text ?? "", at: now };
        delete p.answer;
        kept.push(p);
      }
    }
    if (answers.length === 0) return answers;
    b.pins = kept;
    b.flushedAt = now;
    if (flush) b.flushed = taken;
    // an agent took these: nothing it took can come back through unflush
    else unflushable(b, taken.map((p) => p.id));
    return answers;
  }

  /**
   * Writes a large answer to <state>/answers/<board>/<pin>-r<revision>.txt, after the board it left is written,
   * and puts the path, the size and the first lines in place of text and output. Gives the fields the answer had
   * ("text and output"). When the write fails the answer keeps its fields, so nothing is lost.
   */
  private async saveAnswer(board: string, a: AnswerOut): Promise<string | undefined> {
    const content = answerFileText(a);
    const path = this.answerPath(board, a.pin, a.revision);
    try {
      // an earlier answer of the pin at this revision may have left a file: this one takes its place
      let ok = false;
      for (let i = 0; i < 3 && !ok; i++) {
        await this.storage.remove(path);
        ok = (await this.storage.write(path, content, { ifVersion: 0 })).ok;
      }
      if (!ok) throw new Error("the file kept coming back");
      if (!(await this.entry(board, true))) {
        // the board was deleted meanwhile, and its answer files with it: this one must not stay behind
        await this.discard(path);
        return undefined;
      }
    } catch (e) {
      this.log(`pinboard: saving the answer of ${a.pin}: ${message(e)}`);
      return undefined;
    }
    const what = holds(a);
    delete a.text;
    delete a.output;
    a.file = path;
    a.size = utf8Length(content);
    a.head = head(content);
    return what;
  }

  /** The answer files of a board still on disk, by pin and revision; the agent may delete them. */
  private async answerFiles(board: string): Promise<AnswerFile[]> {
    const dir = this.join(this.answers, board);
    const out: AnswerFile[] = [];
    try {
      for (const e of (await this.storage.list(dir)) ?? []) {
        const m = /^(.*)-r([+-]?\d+)\.txt$/s.exec(e.name);
        if (!m || e.kind !== "file") continue;
        const info = await this.storage.stat(this.join(dir, e.name));
        if (!info) continue;
        out.push({ pin: m[1] ?? "", revision: Number(m[2]), path: this.join(dir, e.name), size: info.size });
      }
    } catch {
      return [];
    }
    return out.sort((a, b) => pinNumber(a.pin) - pinNumber(b.pin) || a.revision - b.revision);
  }

  /** Gives the board of an agent without taking anything out of the queue (board_read). */
  async read(agent: string): Promise<ReadResult> {
    this.agent(agent);
    const b = (await this.owning(agent))?.board;
    if (!b) return { board: null, queued: 0 };
    const pins: PinBrief[] = b.pins.map((p) => {
      const brief: PinBrief = { id: p.id, kind: p.kind, summary: p.summary, revision: p.revision };
      if (p.badge) brief.badge = p.badge;
      if (p.answer) brief.queued = true;
      if (p.draft) brief.draft = true;
      if (p.rephrase) brief.rephrase = { note: p.rephrase.note, at: p.rephrase.at };
      return brief;
    });
    const out = { board: b.id } as ReadResult;
    if (b.name) out.name = b.name;
    if (pins.length > 0) out.pins = pins;
    out.queued = b.pins.filter((p) => p.answer).length;
    const files = await this.answerFiles(b.id);
    if (files.length > 0) out.files = files;
    return out;
  }

  /**
   * Hands queued answers of the board of an agent over once (board_take): those of `pins` (all when empty), at
   * most `count` of them when `count` is above 0, in board order. Pins listed without a queued answer come back
   * in `missing`. A large answer is saved to a file and handed over as its path, size and first lines, unless
   * `inline` is set.
   */
  async take(agent: string, pins: readonly string[] = [], count = 0, inline = false): Promise<TakeResult> {
    this.agent(agent);
    const want = texts(pins, "pins");
    if (typeof count !== "number" || !Number.isInteger(count)) throw invalid("count: takes a whole number");
    if (count < 0) throw invalid("count: 0 or more");
    const none: TakeResult = { board: null, answers: [], left: 0 };
    const out = await this.changeOwned<TakeResult>(
      agent,
      (b) => {
        const missing = want.filter((id) => !findPin(b, id)?.answer);
        const answers = this.takeFrom(b, want.length > 0 ? (p) => want.includes(p.id) : all, count, false);
        const result = { board: b.id, answers } as TakeResult;
        if (missing.length > 0) result.missing = missing;
        result.left = b.pins.filter((p) => p.answer).length;
        return { result, save: answers.length > 0 };
      },
      () => Promise.resolve({ result: none }),
    );
    if (out.board !== null && out.answers.length > 0) {
      if (!inline) {
        for (const a of out.answers) {
          if (large(a)) await this.saveAnswer(out.board, a);
        }
      }
      await this.gcImages(out.board);
    }
    return out;
  }

  /** Takes over a board (board_claim). Without a board ID it creates the board of the agent. */
  async claim(agent: string, board = ""): Promise<ClaimResult> {
    this.agent(agent);
    let b: Board;
    let from = "";
    if (text(board, "board") === "") {
      let own: Entry | null = null;
      for (let i = 0; i < LOOKUPS && !own; i++) {
        own = (await this.owning(agent)) ?? (await this.entry((await this.createFor(agent)).board, true));
        if (own && own.board.owner !== agent) own = null;
      }
      if (!own) throw busy(`the board of ${agent}`);
      b = own.board;
      if (this.fresh.delete(b.id)) this.notify(b.id, true);
    } else {
      ({ board: b, prev: from } = await this.moveTo(board, agent));
    }
    const out = { board: b.id } as ClaimResult;
    if (b.name) out.name = b.name;
    out.pins = b.pins.length;
    if (from) out.from = from;
    return out;
  }

  /** Hands the board of an agent to another agent (board_transfer). Gives the ID of the board. */
  async transfer(agent: string, to: string): Promise<string> {
    this.agent(agent);
    if (goTrim(text(to, "agent")) === "") throw invalid("agent: required");
    capText("agent", to, CAPS.agent);
    oneLine("agent", to);
    for (let i = 0; i < LOOKUPS; i++) {
      const id = await this.ownerId(agent);
      if (id === null) return this.noBoardOf();
      try {
        return (await this.moveTo(id, to, agent)).board.id;
      } catch (e) {
        if (e !== MOVED) throw e;
        this.owned.delete(agent);
      }
    }
    throw busy(`the board of ${agent}`);
  }

  /**
   * Moves a board to an agent by the rules of a claim (section 3); "" leaves it unowned. Gives the board and the
   * previous owner. With `from`, the board must still be owned by that agent, else MOVED is thrown.
   *
   * An agent owns one board, and no write covers two files, so the agent lets go before it takes:
   *   1. the empty board the agent has is deleted, unless it got a pin meanwhile or holds flushed answers the host
   *      has not confirmed with `delivered`, which refuses the move;
   *   2. the marker of the agent names the board to take, so a first pin of the agent now waits and makes none;
   *   3. the board is written with its new owner.
   * Stopped after step 1 or 2, the agent owns no board and the board has the owner it had: nothing needs mending,
   * and the move can be made again.
   */
  private async moveTo(id: string, agent: string, from?: string): Promise<{ board: Board; prev: string }> {
    const target = await this.entry(id);
    if (!target) throw from === undefined ? this.noBoard(id) : MOVED;
    if (from !== undefined && (target.board.owner ?? "") !== from) throw MOVED;
    if ((target.board.owner ?? "") === agent) return { board: target.board, prev: "" };
    if (agent) {
      let reserved = false;
      for (let i = 0; i < LOOKUPS && !reserved; i++) {
        const other = await this.owning(agent);
        if (other?.board.id === id) return { board: other.board, prev: "" };
        if (other) {
          const o = other.board;
          if (o.pins.length > 0) {
            throw conflict(`agent ${agent} owns board ${o.id} with ${o.pins.length} pins; it can't take another board`);
          }
          // answers of a flush the host has not confirmed may come back with unflush, which needs the board
          if (o.flushed?.length) {
            throw conflict(
              `agent ${agent} owns board ${o.id} with ${o.flushed.length} answers on their way to it; it can't take another board until they arrived`,
            );
          }
          let gone: boolean;
          try {
            gone = await this.storage.remove(this.boardFile(o.id), { ifVersion: other.version });
          } catch (e) {
            throw new Error(`deleting board ${o.id}: ${message(e)}`);
          }
          this.owned.delete(agent);
          // not removed: it changed or went meanwhile, so the agent is looked up again
          if (!gone) continue;
          await this.unmark(agent, o.id);
          // the agent was handed the paths of its answer files and may still read them: they stay
          await this.empty(this.imageDir(o.id));
          this.notify(o.id, true);
        }
        reserved = await this.reserve(agent, id);
      }
      if (!reserved) throw busy(`the board of ${agent}`);
    }
    let out: { board: Board; prev: string };
    try {
      out = await this.change(
        id,
        (b) => {
          const prev = b.owner ?? "";
          if (prev === agent) return { result: { board: b, prev: "" }, save: false };
          if (agent) b.owner = agent;
          else delete b.owner;
          return { result: { board: b, prev }, save: true, list: true };
        },
        from,
      );
    } catch (e) {
      // the board was not taken: a first pin of the agent need not wait for it
      await this.unmark(agent, id);
      throw e;
    }
    if (out.prev) {
      this.owned.delete(out.prev);
      await this.unmark(out.prev, id);
    }
    if (agent) this.owned.set(agent, id);
    return out;
  }

  // ---- what the user does ----

  /** A change to one pin of a board a caller names. */
  private changePin<T>(board: string, pin: string, fn: (b: Board, p: Pin) => Step<T>): Promise<T> {
    text(pin, "pin");
    return this.change(text(board, "board"), (b) => {
      const p = findPin(b, pin);
      if (!p) throw notFound(`no pin ${pin} on board ${board}`);
      return fn(b, p);
    });
  }

  /** Stores what the user typed and hasn't sent. */
  async putDraft(board: string, pin: string, reply: ReplyInput): Promise<void> {
    const draft = decodeReply(reply, "reply", true);
    delete draft.at;
    return this.changePin(board, pin, (_b, p) => {
      const r = clone(draft);
      validateReply(p, r, false);
      fixRevision(p, r);
      p.draft = r;
      return { result: undefined, save: true };
    });
  }

  /** Drops a draft. */
  async deleteDraft(board: string, pin: string): Promise<void> {
    return this.changePin(board, pin, (_b, p) => {
      const save = !!p.draft;
      delete p.draft;
      return { result: undefined, save };
    });
  }

  /**
   * Queues an answer, replacing a queued one, and clears the draft. A status pin asks nothing: its dismiss takes
   * it off the board at once, with nothing queued for the agent.
   */
  async putAnswer(board: string, pin: string, reply: ReplyInput): Promise<void> {
    const answer = decodeReply(reply, "reply", true);
    return this.changePin(board, pin, (b, p) => {
      const r = clone(answer);
      validateReply(p, r, true);
      fixRevision(p, r);
      if (p.kind === "status") {
        // off the board and among the dismissed ones, of which the board keeps the latest
        b.pins.splice(b.pins.indexOf(p), 1);
        delete p.answer;
        b.dismissed = [...(b.dismissed ?? []), p].slice(-CAPS.dismissed);
      } else {
        r.at = this.now();
        p.answer = r;
      }
      delete p.draft;
      delete p.changed;
      delete p.unseen;
      return { result: undefined, save: true };
    });
  }

  /** Asks for a clearer wording of a pin, with an optional note: an answer with the action `rephrase`. */
  async rephrase(board: string, pin: string, note = ""): Promise<void> {
    return this.putAnswer(board, pin, note ? { action: "rephrase", text: note } : { action: "rephrase" });
  }

  /** Dismisses a pin, with whatever the user typed: an answer with the action `dismiss`. */
  async dismiss(board: string, pin: string, typed = ""): Promise<void> {
    return this.putAnswer(board, pin, typed ? { action: "dismiss", text: typed } : { action: "dismiss" });
  }

  /** Takes a queued answer back and makes it the draft again. */
  async deleteAnswer(board: string, pin: string): Promise<void> {
    return this.changePin(board, pin, (_b, p) => {
      const a = p.answer;
      if (!a) return { result: undefined, save: false };
      const draft: Reply = { revision: a.revision };
      if (a.choice) draft.choice = a.choice;
      if (a.choices?.length) draft.choices = a.choices;
      if (a.text) draft.text = a.text;
      if (a.output) draft.output = a.output;
      p.draft = draft;
      delete p.answer;
      return { result: undefined, save: true };
    });
  }

  /** Clears the highlight of a pin and marks a new pin seen. */
  async seen(board: string, pin: string): Promise<void> {
    return this.changePin(board, pin, (_b, p) => {
      const save = !!p.changed || !!p.unseen;
      delete p.changed;
      delete p.unseen;
      return { result: undefined, save };
    });
  }

  /**
   * Takes the queue out of a board for delivery to its owner. Each large answer is saved to a file, and the text
   * names it in one line with its path and size.
   */
  async flush(board: string): Promise<FlushResult> {
    const answers = await this.change(text(board, "board"), (b) => {
      const taken = this.takeFrom(b, all, 0, true);
      return { result: taken, save: taken.length > 0 };
    });
    if (answers.length === 0) return { text: "", answers };
    const held: Record<string, string> = {};
    for (const a of answers) {
      if (!large(a)) continue;
      const what = await this.saveAnswer(board, a);
      if (what !== undefined) held[a.pin] = what;
    }
    await this.gcImages(board);
    return { text: flushText(board, answers, held), answers };
  }

  /**
   * Puts answers back after a failed delivery, from the pins of the latest flush, for pins without a newer
   * answer. Pins the flush took off the board come back in their place, and the files the flush saved for large
   * answers among them are deleted. What is not among the flushed pins stays out: an agent took it, removed the
   * pin or updated it since. Gives the number of answers put back.
   */
  async unflush(board: string, answers: readonly Pick<AnswerOut, "pin" | "revision" | "file">[]): Promise<number> {
    if (!Array.isArray(answers)) throw invalid("answers: takes a list");
    const given = answers.map((a, i) => decodeFlushed(a, `answers[${i}]`));
    const back = await this.change(text(board, "board"), (b) => {
      const flushed = b.flushed ?? [];
      const done: typeof given = [];
      for (const a of given) {
        const i = flushed.findIndex((p) => p.id === a.pin);
        const st = flushed[i];
        if (!st) continue;
        const p = findPin(b, a.pin);
        if (!p) insertByID(b, st);
        else if (p.answer) continue;
        else {
          if (st.answer) p.answer = st.answer;
          if (st.answer?.action === "rephrase") {
            if (st.rephrase) p.rephrase = st.rephrase;
            else delete p.rephrase;
          }
        }
        flushed.splice(i, 1);
        done.push(a);
      }
      b.flushed = flushed;
      return { result: done, save: done.length > 0 };
    });
    for (const a of back) {
      // only the file the flush saved for this answer
      if (a.file && a.file === this.answerPath(board, a.pin, a.revision)) await this.discard(a.file);
    }
    return back.length;
  }

  /**
   * Confirms that the answers of the latest flush reached the owner: they are no longer kept for unflush, and the
   * board, once it has no pins, can be let go in a claim or transfer again.
   */
  async delivered(board: string): Promise<void> {
    return this.change(text(board, "board"), (b) => {
      const save = !!b.flushed?.length;
      delete b.flushed;
      return { result: undefined, save };
    });
  }

  /** Claims or transfers a board for the host; null or "" leaves it without an owner. */
  async setOwner(board: string, agent: string | null): Promise<Board> {
    const to = goTrim(agent === null ? "" : text(agent, "agent"));
    capText("agent", to, CAPS.agent);
    oneLine("agent", to);
    return shown((await this.moveTo(text(board, "board"), to)).board);
  }

  /** Names a board: the host names it after the session that owns it. null or "" takes the name off. */
  async setName(board: string, name: string | null): Promise<Board> {
    const to = goTrim(name === null ? "" : text(name, "name"));
    capText("name", to, CAPS.boardName);
    oneLine("name", to);
    return shown(
      await this.change(text(board, "board"), (b) => {
        const save = to !== (b.name ?? "");
        if (to) b.name = to;
        else delete b.name;
        return { result: b, save, list: true };
      }),
    );
  }
}

/** A copy of a board without the pins kept for unflush. */
function shown(b: Board): Board {
  const out = normalBoard(b);
  delete out.flushed;
  return out;
}
