// Several stores on one state directory with no lock between them, against a storage that interleaves their
// calls in every order a seed gives, refuses conditional writes at random and, for some seeds, fails calls. The
// stores pin, update, answer, take, remove, claim and transfer on shared boards; afterwards the files must
// account for everything a call acknowledged.
import { expect, test } from "vitest";
import type { Board } from "../src/index";
import { BoardError, decodeBoard, encodeBoard, scratchTime, Store } from "../src/index";
import { MemoryStorage, seeded } from "./memory-storage";

const SEEDS = 1000;
const STORES = 4;
const PHASES = 3;
const OPS = 9;
/** Agents that hand boards on and take boards over. */
const MOVERS = ["a", "b", "c"];
/** Agents that keep what they have: nobody takes their board and they never hand it on. */
const KEEPERS = ["k1", "k2", "d"];
const AGENTS = [...MOVERS, ...KEEPERS];
const STATE = "/state";
const IMAGE = "/src/shot.png";
/** Two boards of the agent `d`, as a process that died half way left them, for every third seed. */
const LEFT = ["b-left01", "b-left02"];

interface Acked {
  token: string;
  agent: string;
  board: string;
  pin: string;
  image: boolean;
}

interface Run {
  storage: MemoryStorage;
  /** Pins a call acknowledged, and the tokens of every pin tried. */
  pins: Acked[];
  tried: string[];
  /** Answers by token: the pin each went to, and whether the call was acknowledged. */
  answers: Map<string, { key: string; acked: boolean }>;
  /** The tokens of the answers handed over by board_take and pin_remove, in the order they came. */
  handed: string[];
  /** The pins the stores report as removed, as "<board>/<pin>". */
  removed: Set<string>;
  /** Whether the two boards of one owner were there from the start. */
  left: boolean;
  busy: number;
  failures: number;
  opens: number;
}

const key = (board: string, pin: string): string => `${board}/${pin}`;

async function run(seed: number, mutate?: (storage: MemoryStorage) => void): Promise<Run> {
  const storage = new MemoryStorage(seed);
  const png = new Uint8Array(64);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  storage.seed(IMAGE, png);
  storage.lostRaces = 0.1;
  // every fourth seed has calls that throw
  const failing = seed % 4 === 0;
  const dice = seeded(seed ^ 0x5eed);
  if (failing) storage.fail = (_call, path) => path.startsWith(STATE) && dice() < 0.02;
  mutate?.(storage);

  // time moves a little whenever a store asks for it, and by minutes between the phases
  const time = seeded(seed ^ 0xc10c);
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const tick = (): number => (clock += Math.floor(time() * 40));
  const stamp = (): string => new Date(tick()).toISOString().slice(0, 19) + "Z";

  const r: Run = {
    storage,
    pins: [],
    tried: [],
    answers: new Map(),
    handed: [],
    removed: new Set(),
    left: seed % 3 === 0,
    busy: 0,
    failures: 0,
    opens: 0,
  };
  // the user side, opened before there is anything to mend
  const fail = storage.fail;
  storage.fail = undefined;
  const user = await Store.open(storage, STATE, { sleep: storage.turn, clock: tick, now: stamp });
  storage.fail = fail;
  if (r.left) {
    // the one made first has the pins in half of these seeds, the other one in the rest
    const pins = (kind: string, n: number): Board["pins"] =>
      Array.from({ length: n }, (_, i) => ({
        id: `p${i + 1}`,
        kind,
        summary: `left ${i}`,
        from: { agent: "d" },
        createdAt: stamp(),
        updatedAt: stamp(),
        revision: 1,
      }));
    const [first, second] = seed % 2 ? [pins("task", 3), pins("status", 1)] : [pins("status", 1), pins("task", 3)];
    for (const [i, id] of LEFT.entries()) {
      const at = stamp();
      const list = (i === 0 ? first : second) as Board["pins"];
      const b: Board = { id, owner: "d", createdAt: at, updatedAt: stamp(), lastPin: list.length, pins: list };
      storage.seed(`${STATE}/boards/${id}.json`, encodeBoard(b));
      clock += 1000;
    }
  }
  const log = (line: string): void => {
    const m = /^pinboard: \S+ removed (.*) from (\S+): /.exec(line);
    for (const pin of m?.[1]?.split(" ") ?? []) r.removed.add(key(m?.[2] ?? "", pin));
  };
  const options = (i: number) => ({ sleep: storage.turn, random: seeded(seed * 1000 + i), clock: tick, now: stamp, log });
  const attempt = async <T>(call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch (e) {
      if (e instanceof BoardError) {
        if (e.message.includes("is busy")) r.busy++;
        return undefined;
      }
      // only an injected failure may surface as anything but a refusal
      if (!failing) throw e;
      r.failures++;
      return undefined;
    }
  };

  const answering = new Set<string>();
  const stores: (Store | undefined)[] = [];
  let n = 0;
  const worker = async (i: number): Promise<void> => {
    const pick = seeded(seed * 77 + i + n);
    const any = <T>(list: readonly T[]): T => list[Math.floor(pick() * list.length)] as T;
    const open = async (): Promise<void> => {
      r.opens++;
      stores[i] = (await attempt(() => Store.open(storage, STATE, options(i * 100 + r.opens)))) ?? stores[i];
    };
    for (let op = 0; op < OPS; op++) {
      // a process starts in the middle of what the others do, and mends and clears what it finds
      if (!stores[i] || pick() < 0.08) await open();
      const s = stores[i];
      if (!s) continue;
      const roll = pick();
      // boards that agents may take from each other: those the movers pinned on
      const takeable = r.pins.filter((p) => MOVERS.includes(p.agent));
      if (roll < 0.35 || r.pins.length === 0) {
        const token = `pin-${n++}`;
        const agent = any(AGENTS);
        const image = pick() < 0.2;
        r.tried.push(token);
        const content = image
          ? { summary: token, attachments: [{ name: "shot", type: "image" as const, path: IMAGE }] }
          : { summary: token };
        const out = await attempt(() => s.addPin(agent, image ? "approval" : "task", content));
        if (out) r.pins.push({ token, agent, board: out.board, pin: out.pin, image });
      } else if (roll < 0.43) {
        const p = any(r.pins);
        await attempt(() => s.updatePin(any(AGENTS), p.pin, { detail: `updated by ${i}` }));
      } else if (roll < 0.58) {
        const p = any(r.pins);
        const k = key(p.board, p.pin);
        // one answer per pin, so every answer is told apart by where it went
        if (answering.has(k)) continue;
        answering.add(k);
        const token = `answer-${n++}`;
        const entry = { key: k, acked: false };
        r.answers.set(token, entry);
        await attempt(() => s.putAnswer(p.board, p.pin, { action: "answer", text: token }).then(() => (entry.acked = true)));
      } else if (roll < 0.72) {
        const out = await attempt(() => s.take(any(AGENTS), [], pick() < 0.5 ? 1 : 0, true));
        for (const a of out?.answers ?? []) if (a.text) r.handed.push(a.text);
      } else if (roll < 0.8) {
        const p = any(r.pins);
        const out = await attempt(() => s.removePins(any(AGENTS), [p.pin], "stale"));
        for (const a of out?.answers ?? []) if (a.text) r.handed.push(a.text);
      } else if (roll < 0.84 && r.left) {
        // the user dismisses the status pin on a board that was left: the board may be empty from here on
        await attempt(() => s.dismiss(any(LEFT), "p1"));
      } else if (roll < 0.92) {
        if (pick() < 0.3 || takeable.length === 0) await attempt(() => s.claim(any(AGENTS)));
        else await attempt(() => s.claim(any(MOVERS), any(takeable).board));
      } else {
        await attempt(() => s.transfer(any(MOVERS), any(MOVERS)));
      }
    }
  };
  for (let phase = 0; phase < PHASES; phase++) {
    const tasks = Array.from({ length: STORES }, (_, i) => worker(i));
    // while the stores open and mend, the user dismisses the status pin on a board that was left and empties it
    if (r.left && phase === 0) tasks.push(attempt(() => user.dismiss(LEFT[seed % 2 ? 1 : 0] as string, "p1")).then(() => {}));
    await Promise.all(tasks);
    // nothing is under way here, so minutes may pass: markers and scratch files grow old
    clock += Math.floor(time() * 180_000);
  }

  if (!failing) {
    // every call cleans up after itself: nothing staged is left, without any open in between
    expect(scratch(storage), `seed ${seed}: scratch files after the run`).toEqual([]);
  }
  // the next process to open the state directory, two minutes later, with a storage that behaves
  storage.fail = undefined;
  storage.lostRaces = 0;
  clock += 120_000;
  await Store.open(storage, STATE, options(9999));
  return r;
}

const scratch = (storage: MemoryStorage): string[] =>
  [...storage.files.keys()].filter((p) => scratchTime(p.slice(p.lastIndexOf("/") + 1)) !== null);

function boardsOf(storage: MemoryStorage): Board[] {
  const out: Board[] = [];
  for (const [path, f] of storage.files) {
    const m = /^\/state\/boards\/([^/]+)\.json$/.exec(path);
    if (m) out.push(decodeBoard(f.data as string));
  }
  return out;
}

function check(seed: number, r: Run): void {
  const at = `seed ${seed}`;
  const boards = boardsOf(r.storage);

  // one board per owner once an open has mended
  const owners = boards.map((b) => b.owner).filter((o) => o !== undefined);
  expect(new Set(owners).size, `${at}: one board per owner`).toBe(owners.length);

  // pin IDs are given once: no two acknowledged pins share one, and no board holds one twice or one it never gave
  expect(new Set(r.pins.map((p) => key(p.board, p.pin))).size, `${at}: an acknowledged pin ID twice`).toBe(r.pins.length);
  const present = new Map<string, number>();
  const ownerOf = new Map<string, string | undefined>();
  const queued = new Map<string, string>();
  const held: string[] = [];
  for (const b of boards) {
    const ids = [...b.pins, ...(b.dismissed ?? [])].map((p) => p.id);
    expect(new Set(ids).size, `${at}: board ${b.id} holds a pin ID twice`).toBe(ids.length);
    for (const p of b.pins) {
      expect(Number(p.id.slice(1)), `${at}: ${b.id} ${p.id} above lastPin`).toBeLessThanOrEqual(b.lastPin);
      present.set(p.summary, (present.get(p.summary) ?? 0) + 1);
      ownerOf.set(p.summary, b.owner);
      if (p.answer?.text) queued.set(p.answer.text, key(b.id, p.id));
      if (p.attachments?.[0]?.type === "image") held.push(`${STATE}/boards/${b.id}/${p.id}.0.r`);
    }
  }

  // answers: each handed over at most once, and to nobody when it is still queued
  expect(new Set(r.handed).size, `${at}: an answer handed over twice`).toBe(r.handed.length);
  const handedTo = new Set<string>();
  for (const token of r.handed) {
    const a = r.answers.get(token);
    expect(a, `${at}: ${token} was handed over and never given`).toBeDefined();
    expect(queued.has(token), `${at}: ${token} was handed over and is still queued`).toBe(false);
    if (a) handedTo.add(a.key);
  }
  for (const [token, a] of r.answers) {
    if (queued.has(token)) expect(queued.get(token), `${at}: ${token} is on another pin`).toBe(a.key);
    // an acknowledged answer is somewhere: handed over, still queued, or gone with a pin its agent removed
    if (a.acked && !r.handed.includes(token) && !queued.has(token)) {
      expect(r.removed.has(a.key), `${at}: ${token} was acknowledged and is lost`).toBe(true);
    }
  }

  // pins: every acknowledged pin is on one board, unless its agent removed it or took its answer
  for (const token of r.tried) {
    expect(present.get(token) ?? 0, `${at}: ${token} is on the boards more than once`).toBeLessThanOrEqual(1);
  }
  for (const p of r.pins) {
    const k = key(p.board, p.pin);
    const gone = r.removed.has(k) || handedTo.has(k);
    expect(present.get(p.token) ?? 0, `${at}: ${p.token} (${k}), ${gone ? "gone" : "kept"}`).toBe(gone ? 0 : 1);
    if (gone) continue;
    // no run releases a board, so a pin that was acknowledged is on a board somebody owns, and a pin of an
    // agent that keeps its board is on the board of that agent
    expect(ownerOf.get(p.token), `${at}: ${p.token} (${k}) is on a board without an owner`).toBeDefined();
    if (KEEPERS.includes(p.agent)) expect(ownerOf.get(p.token), `${at}: ${p.token} (${k}) left ${p.agent}`).toBe(p.agent);
  }

  // an agent that got a board and never handed it on owns exactly one
  for (const agent of KEEPERS) {
    if (!r.pins.some((p) => p.agent === agent) && !(agent === "d" && r.left)) continue;
    expect(owners.filter((o) => o === agent), `${at}: the boards of ${agent}`).toHaveLength(1);
  }

  // files: nothing staged or temporary, no marker, and the images are those the pins hold
  expect(scratch(r.storage), `${at}: scratch files after the open`).toEqual([]);
  const files = [...r.storage.files.keys()];
  expect(files.filter((p) => p.startsWith(`${STATE}/owners/`)), `${at}: markers`).toEqual([]);
  const images = files.filter((p) => /^\/state\/boards\/[^/]+\/[^/]+$/.test(p));
  for (const image of images) expect(held.some((h) => image.startsWith(h)), `${at}: ${image} is held by no pin`).toBe(true);
  expect(images.length, `${at}: more than one file for an image`).toBeLessThanOrEqual(held.length);
  if (r.failures === 0) expect(images.length, `${at}: an image is missing`).toBe(held.length);
}

test(`stores without a lock lose nothing over ${SEEDS} interleavings`, { timeout: 120_000 }, async () => {
  let pins = 0;
  let handed = 0;
  let busy = 0;
  let failures = 0;
  let opens = 0;
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = await run(seed);
    check(seed, r);
    pins += r.pins.length;
    handed += r.handed.length;
    busy += r.busy;
    failures += r.failures;
    opens += r.opens;
  }
  // the runs did what they are for: pins landed, answers went out, and failures were injected
  expect(pins).toBeGreaterThan(SEEDS * 10);
  expect(handed).toBeGreaterThan(SEEDS);
  expect(failures).toBeGreaterThan(0);
  console.log(`${SEEDS} seeds: ${pins} pins acknowledged, ${handed} answers handed over, ${busy} busy, ${failures} failed calls, ${opens} opens`);
});

test("the same seed gives the same run", async () => {
  const text = (r: Run): string => JSON.stringify([...r.storage.files].map(([p, f]) => [p, String(f.data)]));
  expect(text(await run(7))).toBe(text(await run(7)));
});
