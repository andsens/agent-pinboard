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
  /** RFC 3339 in UTC, in whole seconds. */
  now?: () => string;
  random?: () => number;
  /** For the age of scratch files and markers. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** `list` is set when a board was created, deleted, renamed or changed owner. */
  onChange?: (board: string, list: boolean) => void;
  /** Also tells how an absolute path looks. */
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

function insertByID(b: Board, p: Pin): void {
  let i = b.pins.length;
  while (i > 0 && pinNumber((b.pins[i - 1] as Pin).id) > pinNumber(p.id)) i--;
  b.pins.splice(i, 0, p);
}

function undismiss(b: Board, id: string): boolean {
  const i = b.dismissed?.findIndex((p) => p.id === id) ?? -1;
  if (i < 0) return false;
  b.dismissed?.splice(i, 1);
  return true;
}

/** So that an unflush leaves these pins alone. */
function unflushable(b: Board, ids: readonly string[]): void {
  if (b.flushed) b.flushed = b.flushed.filter((p) => !ids.includes(p.id));
}

/** Looks in the wording before too, for an option an update took away after the user picked it. */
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

/** With `\\` as separator, a path starts with a drive or a share. */
function isAbsolute(path: string, sep: string): boolean {
  return sep === "\\" ? /^([A-Za-z]:[\\/]|\\\\)/.test(path) : path.startsWith("/");
}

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

interface Entry {
  board: Board;
  version: number;
}

interface Step<T> {
  result: T;
  save: boolean;
  list?: boolean;
}

/** Thrown inside the store when the board of an agent is gone or has another owner: the lookup starts over. */
const MOVED = Symbol("moved");

const TRIES = 10;
const LOOKUPS = 4;
const MARKER_FRESH_MS = 5000;
/** A host may limit the size of one read. */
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
  /** Public so that a host or a test may replace them. */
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
    // @ts-ignore the library builds with no host types, and a host may have no timer
    const timer: undefined | ((fn: () => void, ms: number) => unknown) = typeof setTimeout === "function" ? setTimeout : undefined;
    if (!options.sleep && !timer) {
      // a retry without a pause would spin against the writer it lost to
      throw new Error("pinboard: this host has no timer; give the store a sleep function in its options");
    }
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((done) => timer?.(done, ms)));
  }

  /** `state` is an absolute path: agents get the paths of answer files under it. */
  static async open(storage: Storage, state: string, options: StoreOptions = {}): Promise<Store> {
    const s = new Store(storage, text(state, "state"), options);
    await s.oneBoardPerOwner();
    await s.cleanUp();
    return s;
  }

  private join(...parts: string[]): string {
    return parts.join(this.sep);
  }

  private boardFile(id: string): string {
    return this.join(this.dir, id + ".json");
  }

  private imageDir(id: string): string {
    return this.join(this.dir, id);
  }

  private answerPath(board: string, pin: string, revision: number): string {
    return this.join(this.answers, board, `${pin}-r${revision}.txt`);
  }

  private newId(): string {
    let id = "b-";
    for (let i = 0; i < 6; i++) id += ID_CHARS[Math.floor(this.random() * ID_CHARS.length) % ID_CHARS.length];
    return id;
  }

  /** Before try `n` + 2. Random, so that two writers part ways. */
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

  /** A failure only goes to the log: nothing depends on it. */
  private async discard(path: string): Promise<void> {
    try {
      await this.storage.remove(path);
    } catch (e) {
      this.log(`pinboard: removing ${path}: ${message(e)}`);
    }
  }

  private async empty(dir: string): Promise<void> {
    try {
      for (const e of (await this.storage.list(dir)) ?? []) {
        if (e.kind !== "dir") await this.discard(this.join(dir, e.name));
      }
    } catch (e) {
      this.log(`pinboard: clearing ${dir}: ${message(e)}`);
    }
  }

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
   * A file that holds no Board JSON counts as no board, with a line in the log. A file the storage can't read
   * fails the call, or with `quiet` is skipped the same way.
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

  /**
   * `fn` runs once per try on a board just read, so it must change nothing but that board. With `agent`, a board
   * that agent no longer owns throws MOVED.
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

  /** For an agent that owns no board, `none` gives the ID of a board made for it, or the result, or throws. */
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
        this.owned.delete(agent);
      }
    }
    throw busy(`the board of ${agent}`);
  }

  private readonly noBoardOf = (): Promise<never> =>
    Promise.reject(notFound("you own no board; pin something or claim one with board_claim"));

  private async marker(agent: string): Promise<{ path: string; id: string; fresh: boolean; version: number }> {
    const path = this.join(this.owners, checksum(agent));
    const m = await this.storage.read(path);
    const [id = "", at = ""] = (m?.text ?? "").trim().split(" ");
    const fresh = this.clock() - Number(at) < MARKER_FRESH_MS;
    return { path, id: BOARD_ID.test(id) ? id : "", fresh, version: m?.version ?? 0 };
  }

  /**
   * Only once the board the marker names has left the agent: until then the marker is what tells a caller that
   * looked for the board too early. A failure only makes the next first pin of the agent wait.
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
   * Two calls at once, in one process or in two, must end with one board. A caller waits while the marker is
   * fresh and the board it names is not there yet: its maker is between the two writes. A maker that finds its
   * marker replaced afterwards stalled past MARKER_FRESH_MS and takes its board back. Nobody makes a board
   * another caller named, so a deleted board never comes back under its ID.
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
   * The keeper goes by `createdAt` and ID, which never change, so every mender keeps the same board whatever
   * happens to the pins meanwhile. A board somebody changed since the read is left for the next time.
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
    // A marker without a readable time counts as stale.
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

  /** The copy is checked and the source is not, so what is checked is what is kept. */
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
            // a source that can't be read is a mistake of the caller; a copy that can't be written is not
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

  /** A revision of a pin is written once, so no two writers place a file under one name. */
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

  /** Each list has the latest revision first. */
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

  private async gcImages(id: string): Promise<void> {
    try {
      // An image is placed after its board is written, so the files must be listed before the board is read.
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

  /** The size tells the image apart from that of an earlier revision while the new one is on its way. */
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

  async get(id: string): Promise<Board> {
    const got = await this.entry(text(id, "board"));
    if (!got) throw this.noBoard(id);
    return shown(got.board);
  }

  async ownedBy(agent: string): Promise<string> {
    if (text(agent, "agent") === "") return "";
    return (await this.owning(agent))?.board.id ?? "";
  }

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

  private agent(agent: unknown): string {
    if (text(agent, "agent") === "") throw invalid("agent: required");
    return agent as string;
  }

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

  async updatePin(
    agent: string,
    pin: string,
    fields: Record<string, unknown>,
  ): Promise<{ revision: number; stale: boolean; repinned: boolean }> {
    this.agent(agent);
    text(pin, "pin");
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) throw invalid("fields: takes an object");
    // Images are taken in ahead of the write, and a failure is reported where the content is checked.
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
          // stageImages set the size in place of the path on `fresh`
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
            if (undismiss(b, id)) removed.push(id);
            else missing.push(id);
            continue;
          }
          if (p.answer) answers.push(answerOut(p));
          b.pins.splice(i, 1);
          removed.push(id);
        }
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

  /** `limit` 0 takes no limit. */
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
    else unflushable(b, taken.map((p) => p.id));
    return answers;
  }

  /**
   * Runs after the board the answer left is written. Gives the fields the file took the place of; undefined
   * when the answer keeps them.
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

  /** `agent` "" leaves the board unowned. With `from`, a board that agent no longer owns throws MOVED. */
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
          // it changed or went meanwhile: look the agent up again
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

  private changePin<T>(board: string, pin: string, fn: (b: Board, p: Pin) => Step<T>): Promise<T> {
    text(pin, "pin");
    return this.change(text(board, "board"), (b) => {
      const p = findPin(b, pin);
      if (!p) throw notFound(`no pin ${pin} on board ${board}`);
      return fn(b, p);
    });
  }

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

  async deleteDraft(board: string, pin: string): Promise<void> {
    return this.changePin(board, pin, (_b, p) => {
      const save = !!p.draft;
      delete p.draft;
      return { result: undefined, save };
    });
  }

  async putAnswer(board: string, pin: string, reply: ReplyInput): Promise<void> {
    const answer = decodeReply(reply, "reply", true);
    return this.changePin(board, pin, (b, p) => {
      const r = clone(answer);
      validateReply(p, r, true);
      fixRevision(p, r);
      if (p.kind === "status") {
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

  async rephrase(board: string, pin: string, note = ""): Promise<void> {
    return this.putAnswer(board, pin, note ? { action: "rephrase", text: note } : { action: "rephrase" });
  }

  async dismiss(board: string, pin: string, typed = ""): Promise<void> {
    return this.putAnswer(board, pin, typed ? { action: "dismiss", text: typed } : { action: "dismiss" });
  }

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

  async seen(board: string, pin: string): Promise<void> {
    return this.changePin(board, pin, (_b, p) => {
      const save = !!p.changed || !!p.unseen;
      delete p.changed;
      delete p.unseen;
      return { result: undefined, save };
    });
  }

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
      // the caller may pass any path: only the file the flush saved for this answer goes
      if (a.file && a.file === this.answerPath(board, a.pin, a.revision)) await this.discard(a.file);
    }
    return back.length;
  }

  async delivered(board: string): Promise<void> {
    return this.change(text(board, "board"), (b) => {
      const save = !!b.flushed?.length;
      delete b.flushed;
      return { result: undefined, save };
    });
  }

  async setOwner(board: string, agent: string | null): Promise<Board> {
    const to = goTrim(agent === null ? "" : text(agent, "agent"));
    capText("agent", to, CAPS.agent);
    oneLine("agent", to);
    return shown((await this.moveTo(text(board, "board"), to)).board);
  }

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

/** Without the pins kept for unflush. */
function shown(b: Board): Board {
  const out = normalBoard(b);
  delete out.flushed;
  return out;
}
