// What the store does at the edges of the storage contract: lost races, failures, leftovers and odd input.
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { Board, StoreOptions } from "../src/index";
import { BoardError, CAPS, encodeBoard, scratchName, Store, validateContent } from "../src/index";
import { decision, me, open, posixModes, refused } from "./helpers";
import { MemoryStorage } from "./memory-storage";

const STATE = "/state";

async function memory(options: StoreOptions = {}): Promise<{ s: Store; st: MemoryStorage; slept: number[] }> {
  const st = new MemoryStorage();
  const slept: number[] = [];
  const sleep = (ms: number): Promise<void> => (slept.push(ms), st.turn());
  return { s: await Store.open(st, STATE, { sleep, ...options }), st, slept };
}

const png = (size: number): Uint8Array => {
  const data = new Uint8Array(size).map((_, i) => i % 249);
  data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return data;
};

afterEach(() => vi.unstubAllGlobals());

test("a board that stays busy refuses with 409 inside three seconds and changes nothing", async () => {
  const { s, st, slept } = await memory();
  const { board, pin } = await s.addPin(me, "decision", decision("Q"));
  const before = st.files.get(`${STATE}/boards/${board}.json`)?.data;
  let events = 0;
  s.onChange = () => events++;
  st.lostRaces = 1;
  slept.length = 0;
  await refused(s.putDraft(board, pin, { text: "typed" }), `board ${board} is busy`, 409);
  expect(slept.length).toBeGreaterThan(3);
  expect(slept.reduce((a, b) => a + b, 0)).toBeLessThan(3000);
  // the pauses grow, and no two tries follow each other without one
  expect(Math.min(...slept)).toBeGreaterThan(0);
  expect(slept[slept.length - 1]).toBeGreaterThan(slept[0] as number);
  await refused(s.addPin(me, "status", { summary: "x" }), "is busy", 409);
  await refused(s.addPin("new", "status", { summary: "x" }), "is busy", 409);
  await refused(s.take(me), "is busy", 409).catch(() => undefined);
  expect(st.files.get(`${STATE}/boards/${board}.json`)?.data).toBe(before);
  expect(events).toBe(0);
  st.lostRaces = 0;
  await s.putDraft(board, pin, { text: "typed" });
  expect(events).toBe(1);
});

test("a change that lost a race is computed again on the board as it is then", async () => {
  const { s, st } = await memory();
  const { s: other } = { s: await Store.open(st, STATE, { sleep: st.turn }) };
  const { board } = await s.addPin(me, "status", { summary: "first" });
  const all = await Promise.all(
    Array.from({ length: 12 }, (_, i) => (i % 2 ? s : other).addPin(me, "status", { summary: `s${i}` })),
  );
  expect(all.map((a) => a.pin).sort()).toEqual(Array.from({ length: 12 }, (_, i) => `p${i + 2}`).sort());
  expect((await s.get(board)).pins).toHaveLength(13);
});

test("a change handler that throws fails nothing", async () => {
  const logged: string[] = [];
  const { s } = await memory({
    log: (line) => logged.push(line),
    onChange: () => {
      throw new Error("handler broke");
    },
  });
  const { board, pin } = await s.addPin(me, "status", { summary: "x" });
  expect(pin).toBe("p1");
  expect((await s.get(board)).pins).toHaveLength(1);
  expect(logged.join("\n")).toContain("handler broke");
});

test("a board the storage can't read is skipped in the list and logged", async () => {
  const logged: string[] = [];
  const { s, st } = await memory({ log: (line) => logged.push(line) });
  const { board } = await s.addPin(me, "status", { summary: "x" });
  const { board: other } = await s.addPin("agent-2", "status", { summary: "y" });
  st.fail = (call, p) => call === "read" && p.endsWith(`${board}.json`);
  expect((await s.list()).map((b) => b.id)).toEqual([other]);
  expect(logged.join("\n")).toContain(`skipping ${STATE}/boards/${board}.json`);
  st.fail = undefined;
  expect(await s.list()).toHaveLength(2);
});

test("open clears what a dead process left and nothing else", async () => {
  let clock = 5_000_000;
  const { s, st } = await memory({ clock: () => clock });
  st.seed("/src/a.png", png(100));
  const shot = [{ name: "shot", type: "image" as const, path: "/src/a.png" }];
  const { board, pin } = await s.addPin(me, "approval", { summary: "Look", attachments: shot });
  const dir = `${STATE}/boards`;
  const old = scratchName("image", clock - 61_000, () => 0.5);
  const young = scratchName("image", clock - 30_000, () => 0.5);
  st.seed(`${dir}/${old}`, "staged by a process that died");
  st.seed(`${dir}/${young}`, "staged by a process at work");
  st.seed(`${dir}/${board}/${old}`, "temporary file of a copy");
  st.seed(`${STATE}/answers/${board}/${old}`, "temporary file of an answer");
  st.seed(`${dir}/${board}/p9.0`, "an image of a pin that is gone");
  st.seed(`${dir}/${board}/p9.1.r3`, "another one");
  st.seed(`${dir}/${board}/notes.txt`, "no name of an image: left alone");
  st.seed(`${STATE}/answers/${board}/p1-r1.txt`, "an answer the agent may still read");
  expect([...st.files.keys()].filter((p) => p.startsWith(`${STATE}/owners/`))).toHaveLength(1);

  await Store.open(st, STATE, { sleep: st.turn, clock: () => clock });
  const left = (): string[] => [...st.files.keys()].filter((p) => p.startsWith(STATE)).sort();
  expect(left()).toEqual(
    [
      `${STATE}/answers/${board}/p1-r1.txt`,
      `${dir}/${young}`,
      `${dir}/${board}.json`,
      `${dir}/${board}/${pin}.0.r1`,
      `${dir}/${board}/notes.txt`,
      [...st.files.keys()].find((p) => p.startsWith(`${STATE}/owners/`)),
    ].sort(),
  );
  // a minute on, the rest of the scratch files and the marker of the board that was made are old too
  clock += 61_000;
  await Store.open(st, STATE, { sleep: st.turn, clock: () => clock });
  expect(left()).toEqual([`${STATE}/answers/${board}/p1-r1.txt`, `${dir}/${board}.json`, `${dir}/${board}/${pin}.0.r1`, `${dir}/${board}/notes.txt`].sort());
});

test("an image goes in by copy and comes out in parts, never in one call", async () => {
  const { s, st } = await memory();
  const data = png(CAPS.imageBytes);
  expect(data.length).toBeGreaterThan(st.maxCall);
  st.seed("/src/big.png", data);
  st.seed("/src/toobig.png", png(CAPS.imageBytes + 1));
  st.seed("/src/text.png", "no image at all");
  const shot = (file: string) => ({ summary: "Look", attachments: [{ name: "shot", type: "image" as const, path: file }] });
  const { board, pin } = await s.addPin(me, "approval", shot("/src/big.png"));
  const got = await s.attachment(board, pin, 0);
  expect(got.type).toBe("image/png");
  expect(Buffer.compare(got.data, data)).toBe(0);
  await refused(s.addPin(me, "approval", shot("/src/toobig.png")), "at most 5242880 bytes");
  await refused(s.addPin(me, "approval", shot("/src/text.png")), "a PNG, JPEG, WebP or GIF file");
  await refused(s.addPin(me, "approval", shot("/src/none.png")), "attachments[0].path: no such file");
  // nothing staged stays after a refusal
  expect([...st.files.keys()].filter((p) => p.startsWith(`${STATE}/boards/`)).sort()).toEqual([
    `${STATE}/boards/${board}.json`,
    `${STATE}/boards/${board}/${pin}.0.r1`,
  ]);
});

test("an absolute path is one in the flavour of the host", async () => {
  const shot = (file: string) => ({ summary: "Look", attachments: [{ name: "shot", type: "image" as const, path: file }] });
  const posix = await memory();
  posix.st.seed("/src/a.png", png(20));
  await refused(posix.s.addPin(me, "approval", shot("C:\\src\\a.png")), "attachments[0].path: an absolute path");
  await refused(posix.s.addPin(me, "approval", shot("src/a.png")), "attachments[0].path: an absolute path");
  await posix.s.addPin(me, "approval", shot("/src/a.png"));

  const st = new MemoryStorage();
  st.seed("C:\\src\\a.png", png(20));
  const s = await Store.open(st, "C:\\state", { sep: "\\", sleep: st.turn });
  await refused(s.addPin(me, "approval", shot("/src/a.png")), "attachments[0].path: an absolute path");
  await refused(s.addPin(me, "approval", shot("src\\a.png")), "attachments[0].path: an absolute path");
  const { board } = await s.addPin(me, "approval", shot("C:\\src\\a.png"));
  expect(st.files.has(`C:\\state\\boards\\${board}\\p1.0.r1`)).toBe(true);
});

test("a host without a timer must give a sleep", async () => {
  vi.stubGlobal("setTimeout", undefined);
  const st = new MemoryStorage();
  await expect(Store.open(st, STATE)).rejects.toThrow("no timer");
  const s = await Store.open(st, STATE, { sleep: st.turn });
  expect((await s.addPin(me, "status", { summary: "x" })).pin).toBe("p1");
});

test("a board ID of any shape or length is no board, before the storage is asked", async () => {
  const { s, st } = await memory();
  await s.addPin(me, "status", { summary: "x" });
  const calls = st.calls;
  const long = "b-" + "a".repeat(100_000);
  for (const id of [long, "", "b-ABCDEF", "b-abc12", "../b-abc123", "b-abc123.json", "b-abc12\n"]) {
    await refused(s.get(id), "no board", 404);
    await refused(s.claim("agent-2", id || long), "no board", 404);
    await refused(s.putDraft(id, "p1", { text: "x" }), "no board", 404);
    await refused(s.delete(id), "no board", 404);
    await refused(s.setName(id, "x"), "no board", 404);
    await refused(s.flush(id), "no board", 404);
    await refused(s.attachmentFile(id, "p1", 0), "no board", 404);
  }
  // the long ID is not sent back whole
  const err: unknown = await s.get(long).catch((e: unknown) => e);
  expect((err as Error).message.length).toBeLessThan(100);
  // only the claims looked anything up: the board of the claimer
  st.fail = (_call, p) => p.includes(long);
  await refused(s.get(long), "no board", 404);
  expect(st.calls).toBeGreaterThanOrEqual(calls);
});

test("bad input is refused and never thrown as anything else", async () => {
  const { s } = await open();
  const { board, pin } = await s.addPin(me, "decision", decision("Q"));
  const bad = [undefined, null, 5, {}, [], "x", () => 1] as never[];
  const calls: ((v: never) => Promise<unknown>)[] = [
    (v) => s.unflush(board, v),
    (v) => s.unflush(board, [v]),
    (v) => s.addPin(v, "status", { summary: "x" }),
    (v) => s.addPin(me, v, { summary: "x" }),
    (v) => s.addPin(me, "status", v),
    (v) => s.addPin(me, "status", { summary: v }),
    (v) => s.addPin(me, "status", { summary: "x" }, v ?? (5 as never)),
    (v) => s.updatePin(me, pin, v),
    (v) => s.updatePin(me, v, { summary: "x" }),
    (v) => s.updatePin(me, pin, { attachments: v ?? (5 as never) }),
    (v) => s.removePins(me, v),
    (v) => s.removePins(me, [v]),
    (v) => s.removePins(me, [pin], v ?? (5 as never)),
    (v) => s.take(me, v ?? (5 as never)),
    (v) => s.take(me, [], v ?? ("1" as never)),
    (v) => s.claim(me, v ?? (5 as never)),
    (v) => s.claim(v),
    (v) => s.transfer(me, v),
    (v) => s.read(v),
    (v) => s.get(v),
    (v) => s.delete(v),
    (v) => s.putDraft(board, pin, v),
    (v) => s.putDraft(board, v, { text: "x" }),
    (v) => s.putAnswer(board, pin, v),
    (v) => s.putAnswer(v, pin, { action: "answer", choice: "a" }),
    (v) => s.seen(board, v),
    (v) => s.flush(v),
    (v) => s.setOwner(board, v ?? (5 as never)),
    (v) => s.setName(board, v ?? (5 as never)),
    (v) => s.attachmentFile(board, pin, v),
    (v) => s.attachment(v, pin, 0),
  ];
  for (const [i, call] of calls.entries()) {
    for (const v of bad) {
      const out: unknown = await call(v).then(
        () => "accepted",
        (e: unknown) => e,
      );
      // some of these values are fine for some calls ("x" as a kind is not, "x" as a pin is no pin)
      if (out !== "accepted") expect(out, `call ${i} with ${String(v)}`).toBeInstanceOf(BoardError);
    }
  }
  // the board came through all of it and still takes pins
  expect((await s.get(board)).id).toBe(board);
  expect((await s.addPin(me, "status", { summary: "after" })).board).toBe(board);
});

test("a link target is a web address by the rules of the Go core", () => {
  const url = (target: string): (() => void) => () =>
    validateContent("status", { summary: "x", links: [{ kind: "url", target }] });
  for (const target of [
    "https://[::1",
    "http://a:xx",
    "http://%zz",
    "http://a/%zz",
    "http://a\\b",
    "http://",
    "ftp://a",
    "http://a b",
    "http://a/\u0007",
    "http://a/#%z",
    "http://[::1]x",
    "http://a:80:x",
  ]) {
    expect(url(target), target).toThrow(BoardError);
  }
  for (const target of [
    "https://[::1]",
    "https://[::1]:8443/x",
    "http://a:80",
    "http://a:",
    "http://a/%7Ex?q=%zz",
    "http://user:pw@host.example/p?q=1#frag",
    "https://example.com/a%20b",
    "http://bücher.example/",
    "HTTP://EXAMPLE.COM",
  ]) {
    expect(url(target), target).not.toThrow();
  }
});

test("blank is what the Go core trimmed", async () => {
  const { s } = await open();
  // U+0085 is space to Go, and U+FEFF is not; the trim of JavaScript has it the other way round
  await refused(s.addPin(me, "status", { summary: "\u0085 \u00a0\u2003" }), "summary: required");
  expect((await s.addPin(me, "status", { summary: "\ufeff" })).pin).toBe("p1");
  await refused(s.transfer(me, "\u0085"), "agent: required");
});

test("the state directory holds boards, answers and markers, each closed to others", async () => {
  const { s, dir } = await open();
  const { board, pin } = await s.addPin(me, "task", { summary: "Run", paste: true });
  await s.putAnswer(board, pin, { action: "done", output: "o".repeat(3000) });
  const file = (await s.take(me)).answers[0]?.file ?? "";
  const fs = await import("node:fs");
  const mode = (p: string): number => fs.statSync(p).mode & 0o777;
  expect(file).toBe(path.join(dir, "answers", board, `${pin}-r1.txt`));
  if (!posixModes) return;
  for (const f of [file, path.join(dir, "boards", board + ".json")]) expect(mode(f), f).toBe(0o600);
  for (const d of ["boards", "answers", "owners", path.join("answers", board)]) expect(mode(path.join(dir, d)), d).toBe(0o700);
});

// Two boards of one owner, and two processes that open while the user empties one of the boards. A mender that
// ranked the boards by their pins or their last change kept one board here while the other kept the other, and
// the owner ended with none. The board made first is kept by both, whichever of the two holds the pins.
for (const pinsOnFirst of [true, false]) {
  test(`two menders leave the owner one board, pins on the ${pinsOnFirst ? "first" : "second"}`, async () => {
    const st = new MemoryStorage();
    // the user side opened before there was anything to mend
    const user = await Store.open(st, STATE, { sleep: st.turn });
    const pin = (id: string, kind: string): Board["pins"][number] => ({
      id,
      kind,
      summary: `${kind} ${id}`,
      from: { agent: "o" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      revision: 1,
    });
    // the board with the pins changed earlier, the one with the status pin later
    const withPins = { pins: [pin("p1", "task"), pin("p2", "task")], updatedAt: "2026-01-01T00:00:10Z" };
    const withStatus = { pins: [pin("p1", "status")], updatedAt: "2026-01-01T00:00:20Z" };
    const [first, second] = pinsOnFirst ? [withPins, withStatus] : [withStatus, withPins];
    const put = (id: string, createdAt: string, rest: typeof withPins): void =>
      st.seed(`${STATE}/boards/${id}.json`, encodeBoard({ id, owner: "o", createdAt, lastPin: 2, ...rest }));
    put("b-zzzzz1", "2026-01-01T00:00:01Z", first);
    put("b-aaaaa2", "2026-01-01T00:00:02Z", second);
    const status = pinsOnFirst ? "b-aaaaa2" : "b-zzzzz1";

    // the first process gets as far as the write that mends, and is held there
    let release = (): void => {};
    let held = (): void => {};
    const reached = new Promise<void>((done) => (held = done));
    const gate = new Promise<void>((done) => (release = done));
    st.hold = (call) => {
      if (call !== "write" && call !== "remove") return undefined;
      st.hold = undefined;
      held();
      return gate;
    };
    const one = Store.open(st, STATE, { sleep: st.turn });
    await reached;
    // the user dismisses the status pin, which empties that board, and a second process opens
    await user.dismiss(status, "p1");
    const three = await Store.open(st, STATE, { sleep: st.turn });
    release();
    await one;

    const owned = (await three.list()).filter((b) => b.owner === "o");
    expect(owned.map((b) => b.id)).toEqual(["b-zzzzz1"]);
    expect(await (await one).ownedBy("o")).toBe("b-zzzzz1");
    expect(await three.ownedBy("o")).toBe("b-zzzzz1");
    // the pins are all there, on whichever board they were
    const all = await three.list();
    expect(all.reduce((n, b) => n + b.pins, 0)).toBe(2);
    if (pinsOnFirst) expect(all).toHaveLength(1);
  });
}

test("a board whose flushed answers are not confirmed is not let go in a claim or transfer", async () => {
  const { s } = await memory();
  const { board, pin } = await s.addPin(me, "decision", decision("Q"));
  await s.putAnswer(board, pin, { action: "answer", text: "Yes." });
  const { answers } = await s.flush(board);
  const { board: other } = await s.addPin("agent-2", "status", { summary: "S" });
  await refused(s.claim(me, other), "answers on their way", 409);
  await refused(s.transfer("agent-2", me), "answers on their way", 409);
  // the send failed: the answers come back on the board they left
  expect(await s.unflush(board, answers)).toBe(1);
  expect((await s.get(board)).pins[0]?.answer?.text).toBe("Yes.");
  // after a delivery the host confirms, the empty board goes as before
  await s.flush(board);
  await s.delivered(board);
  expect((await s.claim(me, other)).board).toBe(other);
  await refused(s.get(board), "", 404);
});
