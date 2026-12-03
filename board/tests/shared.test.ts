// Several stores on one state directory, as when every session of a host runs its own copy of the library. These
// have no Go test: the Go core was the one process on a state directory.
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { decision, me, open, pinIDs } from "./helpers";

test("two stores write one board at the same time and lose nothing", async () => {
  const { s: one, dir } = await open();
  const { s: two } = await open(dir);
  const { board } = await one.addPin(me, "decision", decision("First"));
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < 20; i++) {
    calls.push(one.addPin(me, "status", { summary: `one ${i}` }));
    calls.push(two.addPin(me, "status", { summary: `two ${i}` }));
    calls.push((i % 2 ? one : two).putDraft(board, "p1", { text: `typed ${i}` }));
  }
  await Promise.all(calls);
  const b = await one.get(board);
  // every pin landed, each with an ID of its own, in the order of the IDs
  expect(pinIDs(b)).toEqual(Array.from({ length: 41 }, (_, i) => `p${i + 1}`));
  expect(b.lastPin).toBe(41);
  expect(b.pins[0]?.draft?.text).toMatch(/^typed \d+$/);
  // one board and no temporary file left
  expect(fs.readdirSync(path.join(dir, "boards"))).toEqual([board + ".json"]);
  expect(fs.readdirSync(dir).sort()).toEqual(["boards", "owners"]);
});

test("two stores give two first pins of one agent one board", async () => {
  const { s: one, dir } = await open();
  const { s: two } = await open(dir);
  const [a, b] = await Promise.all([
    one.addPin(me, "status", { summary: "one" }),
    two.addPin(me, "status", { summary: "two" }),
  ]);
  expect(a.board).toBe(b.board);
  expect(await one.list()).toHaveLength(1);
});

test("a store sees what another store wrote", async () => {
  const { s: one, dir } = await open();
  const { s: two } = await open(dir);
  const { board, pin } = await one.addPin(me, "decision", decision("Q"));
  expect((await two.read(me)).board).toBe(board);
  await two.putAnswer(board, pin, { action: "answer", choice: "a" });
  expect((await one.read(me)).queued).toBe(1);
  // the board moves on: the store that knew the old owner looks again
  await one.transfer(me, "other");
  expect((await two.read(me)).board).toBeNull();
  expect((await two.take("other")).answers).toHaveLength(1);
  expect((await one.take("other")).answers).toHaveLength(0);
});

test("a reader never sees a part of a board file", async () => {
  const { s: one, dir } = await open();
  const { s: two } = await open(dir);
  const { board } = await one.addPin(me, "status", { summary: "x".repeat(160), detail: "y".repeat(4000) });
  let writing = true;
  const writes = (async () => {
    try {
      for (let i = 0; i < 40; i++) await one.addPin(me, "status", { summary: `s${i}`, detail: "z".repeat(4000) });
    } finally {
      // a writer that failed ends the reads too, and the test fails on its error below
      writing = false;
    }
  })();
  writes.catch(() => {});
  let reads = 0;
  while (writing) {
    // a board is replaced in one step, so get and list parse a whole file
    expect((await two.get(board)).id).toBe(board);
    expect(await two.list()).toHaveLength(1);
    reads++;
  }
  await writes;
  expect(reads).toBeGreaterThan(0);
});
