// The shared stream of src/events.ts with stand-ins for EventSource, BroadcastChannel and Web Locks. Run: npm test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Deps, type Kind, listenShared } from "../src/events.ts";

/** One browser: streams it opened, channels by name, and a queue per lock. */
function browser() {
  const sources: { url: string; open: boolean; emit(kind: string, data: string): void }[] = [];
  const channels = new Map<string, Set<{ onmessage: ((e: { data: unknown }) => void) | null; closed: boolean }>>();
  const queues = new Map<string, (() => Promise<void>)[]>();
  const run = (name: string) => {
    const q = queues.get(name)!;
    const head = q[0];
    if (!head) return;
    void head().then(() => {
      q.shift();
      run(name);
    });
  };
  const deps: Deps = {
    source(url) {
      const listeners = new Map<string, ((e: { data?: unknown }) => void)[]>();
      const s = {
        url,
        open: true,
        emit: (kind: string, data: string) => listeners.get(kind)?.forEach((l) => l({ data })),
        addEventListener: (type: string, l: (e: { data?: unknown }) => void) => listeners.set(type, [...(listeners.get(type) ?? []), l]),
        close: () => (s.open = false),
      };
      sources.push(s);
      return s;
    },
    channel(name) {
      const peers = channels.get(name) ?? new Set();
      channels.set(name, peers);
      const ch = {
        onmessage: null as ((e: { data: unknown }) => void) | null,
        closed: false,
        postMessage(data: unknown) {
          // Like BroadcastChannel: every other open channel of the name, never the sender.
          for (const p of peers) if (p !== ch && !p.closed) p.onmessage?.({ data: structuredClone(data) });
        },
        close() {
          ch.closed = true;
          peers.delete(ch);
        },
      };
      peers.add(ch);
      return ch;
    },
    locks: {
      request(name, callback) {
        const q = queues.get(name) ?? [];
        queues.set(name, q);
        q.push(callback);
        if (q.length === 1) run(name);
        return Promise.resolve();
      },
    },
  };
  return { deps, sources, open: () => sources.filter((s) => s.open) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("seven views share one stream and all get every event", async () => {
  const b = browser();
  const got: [number, Kind, string][][] = [];
  const stops = Array.from({ length: 7 }, (_, i) => {
    got.push([]);
    return listenShared("api/events", "pb", (kind, data) => got[i]!.push([i, kind, data]), b.deps);
  });
  await tick();
  assert.equal(b.open().length, 1);
  b.open()[0]!.emit("board", '{"id":"b1"}');
  for (const [i, events] of got.entries()) assert.deepEqual(events, [[i, "board", '{"id":"b1"}']]);
  stops.forEach((s) => s());
});

test("when the view with the stream goes, the next one opens it", async () => {
  const b = browser();
  const second: Kind[] = [];
  const stopFirst = listenShared("api/events", "pb", () => {}, b.deps);
  const stopSecond = listenShared("api/events", "pb", (kind) => second.push(kind), b.deps);
  await tick();
  const first = b.open()[0]!;
  stopFirst();
  await tick();
  assert.equal(first.open, false);
  assert.equal(b.open().length, 1);
  assert.notEqual(b.open()[0], first);
  b.open()[0]!.emit("open", "");
  assert.deepEqual(second, ["open"]);
  stopSecond();
  await tick();
  assert.equal(b.open().length, 0);
});

test("a view stopped before its turn never opens a stream", async () => {
  const b = browser();
  const stopFirst = listenShared("api/events", "pb", () => {}, b.deps);
  const stopSecond = listenShared("api/events", "pb", () => {}, b.deps);
  stopSecond();
  stopFirst();
  await tick();
  assert.equal(b.sources.length, 1);
  assert.equal(b.open().length, 0);
});

test("without locks or channels every view opens its own stream", () => {
  const b = browser();
  const deps: Deps = { source: b.deps.source };
  listenShared("api/events", "pb", () => {}, deps);
  listenShared("api/events", "pb", () => {}, deps);
  assert.equal(b.open().length, 2);
});
