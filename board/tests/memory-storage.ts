// A Storage in memory that plays the worst neighbour a store can have. Every call waits in a pool, and a
// scheduler lets one waiting call through at a time, picked by a seeded random number: so the calls of several
// stores interleave in an order that a seed repeats. A conditional write may be refused although its version
// holds, as if another writer had won, and a hook can make any call throw.
import type { DirEntry, FileInfo, Storage } from "../src/storage";

/** A random number generator that a seed repeats (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Call = "read" | "write" | "remove" | "list" | "stat" | "readBytes" | "copy";

interface File {
  data: string | Uint8Array;
  version: number;
}

const bytes = (data: string | Uint8Array): Uint8Array =>
  typeof data === "string" ? new TextEncoder().encode(data) : data;

export class MemoryStorage implements Storage {
  readonly files = new Map<string, File>();
  /** The share of conditional writes refused although their version holds. */
  lostRaces = 0;
  /** Makes a call throw when it returns true. The call changes nothing then. */
  fail: ((call: Call, path: string) => boolean) | undefined;
  /** The most one call reads or writes, as on a host whose engine limits a call. Copies are not limited. */
  maxCall = 4194304;
  /** Keeps a call waiting for as long as the promise it gives is open. */
  hold: ((call: Call, path: string) => Promise<void> | undefined) | undefined;
  /** The calls made, for tests that count them. */
  calls = 0;

  private readonly random: () => number;
  private readonly waiting: (() => void)[] = [];
  private pumping = false;
  private versions = 0;

  constructor(seed = 1) {
    this.random = seeded(seed);
  }

  /** Waits for a turn. A store sleeps through this too, so a pause is one more point where others run. */
  turn = (): Promise<void> =>
    new Promise<void>((go) => {
      this.waiting.push(go);
      if (!this.pumping) {
        this.pumping = true;
        setImmediate(this.pump);
      }
    });

  private readonly pump = (): void => {
    const i = Math.floor(this.random() * this.waiting.length);
    const [go] = this.waiting.splice(i, 1);
    go?.();
    // whoever went runs to its next call before the next one is picked
    if (this.waiting.length > 0) setImmediate(this.pump);
    else setImmediate(() => (this.waiting.length > 0 ? this.pump() : void (this.pumping = false)));
  };

  private async enter(call: Call, path: string): Promise<void> {
    await this.turn();
    await this.hold?.(call, path);
    this.calls++;
    if (this.fail?.(call, path)) throw new Error(`${call} ${path} failed: EIO`);
  }

  private within(call: Call, path: string, size: number): void {
    if (size > this.maxCall) throw new Error(`${call} ${path} failed: ${size} bytes in one call`);
  }

  private put(path: string, data: string | Uint8Array): number {
    const version = ++this.versions;
    this.files.set(path, { data, version });
    return version;
  }

  /** Puts a file there without a turn, for the set-up of a test. */
  seed(path: string, data: string | Uint8Array): void {
    this.put(path, data);
  }

  async read(path: string): Promise<{ text: string; version: number } | null> {
    await this.enter("read", path);
    const f = this.files.get(path);
    if (!f) return null;
    this.within("read", path, bytes(f.data).length);
    return { text: typeof f.data === "string" ? f.data : new TextDecoder().decode(f.data), version: f.version };
  }

  async write(path: string, text: string, { ifVersion }: { ifVersion: number }): Promise<{ ok: boolean; version: number }> {
    await this.enter("write", path);
    this.within("write", path, text.length);
    const version = this.files.get(path)?.version ?? 0;
    if (version !== ifVersion || this.random() < this.lostRaces) return { ok: false, version };
    return { ok: true, version: this.put(path, text) };
  }

  async remove(path: string, condition?: { ifVersion: number }): Promise<boolean> {
    await this.enter("remove", path);
    const f = this.files.get(path);
    if (!f || (condition && f.version !== condition.ifVersion)) return false;
    return this.files.delete(path);
  }

  async list(dir: string): Promise<DirEntry[] | null> {
    await this.enter("list", dir);
    const names = new Map<string, DirEntry["kind"]>();
    for (const path of this.files.keys()) {
      if (!path.startsWith(dir + "/")) continue;
      const rest = path.slice(dir.length + 1);
      const cut = rest.indexOf("/");
      if (cut < 0) names.set(rest, "file");
      else names.set(rest.slice(0, cut), "dir");
    }
    if (names.size === 0) return null;
    return [...names].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, kind]) => ({ name, kind }));
  }

  async stat(path: string): Promise<FileInfo | null> {
    await this.enter("stat", path);
    const f = this.files.get(path);
    if (f) return { kind: "file", size: bytes(f.data).length };
    for (const p of this.files.keys()) if (p.startsWith(path + "/")) return { kind: "dir", size: 0 };
    return null;
  }

  async readBytes(path: string, range?: { offset: number; length: number }): Promise<Uint8Array | null> {
    await this.enter("readBytes", path);
    const f = this.files.get(path);
    if (!f) return null;
    const data = bytes(f.data);
    this.within("readBytes", path, range ? range.length : data.length);
    return range ? data.slice(range.offset, range.offset + range.length) : data.slice();
  }

  async copy(from: string, to: string): Promise<void> {
    await this.enter("copy", to);
    const f = this.files.get(from);
    if (!f) throw new Error(`copy ${from} failed: ENOENT`);
    this.put(to, f.data);
  }
}
