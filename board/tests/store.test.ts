// The tests of internal/pinboard/store_test.go of the Go core (in the git history up to v0.3.0), case by case.
// Each test carries the name of the Go test it ports.
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import type { AnswerOut, Attachment, Content, Option, Storage } from "../src/index";
import { BoardError, CAPS, flushText, large, LARGE_ANSWER, parseContent } from "../src/index";
import { decision, exists, me, open, pinIDs, pngFile, refused, tempDir } from "./helpers";
import { nodeStorage } from "../node/storage";

const three: Option[] = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
  { id: "c", label: "C" },
];

const names = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

test("TestQueueAndFlush", async () => {
  const { s } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("Which one?"));
  const { pin: p2 } = await s.addPin(me, "decision", decision("Unanswered"));
  const { pin: p3 } = await s.addPin(me, "status", { summary: "3/5 green" });
  await s.putDraft(board, p1, { text: "maybe a" });
  await s.putAnswer(board, p1, { action: "answer", choice: "a", text: "A, keep it simple" });
  await s.putAnswer(board, p3, { action: "dismiss" });

  let b = await s.get(board);
  // an answer clears the draft and is queued
  expect(b.pins[0]?.draft).toBeUndefined();
  expect(b.pins[0]?.answer?.at).toBeTruthy();
  // a dismissed status pin leaves at once, with nothing queued
  expect((await s.list())[0]).toMatchObject({ queued: 1, pins: 2 });

  let flush = await s.flush(board);
  expect(flush.answers).toHaveLength(1);
  expect(flush.answers[0]).toMatchObject({ pin: p1, label: "A" });
  expect(flush.text).toBe(
    `Pinboard answers (1), board ${board}:\n\np1 decision "Which one?": answer\nOption: A\n> A, keep it simple\n`,
  );
  b = await s.get(board);
  expect(pinIDs(b)).toEqual([p2]);
  expect(b.flushedAt).toBeTruthy();
  flush = await s.flush(board);
  expect(flush).toEqual({ text: "", answers: [] });
});

test("TestReadAndTake", async () => {
  const { s } = await open();
  const none = await s.read(me);
  expect(none.board).toBeNull();
  expect(none.pins).toBeUndefined();
  const { board, pin: p1 } = await s.addPin(me, "task", { summary: "Rebuild", command: "make", paste: true });
  const { pin: p2 } = await s.addPin(me, "decision", decision("Later"));
  const { pin: p3 } = await s.addPin(me, "decision", decision("Third"));
  const { pin: p4 } = await s.addPin(me, "decision", decision("Fourth"));
  await s.putAnswer(board, p1, { action: "done", output: "built\nok" });
  await s.putDraft(board, p2, { choice: "b" });
  await s.putAnswer(board, p3, { action: "answer", choice: "a" });
  await s.putAnswer(board, p4, { action: "rephrase", text: "shorter" });

  // reading consumes nothing
  for (let i = 0; i < 2; i++) {
    const r = await s.read(me);
    expect(r.board).toBe(board);
    expect(r.queued).toBe(3);
    expect(r.pins).toHaveLength(4);
    expect(r.pins?.[0]?.queued).toBe(true);
    expect(r.pins?.[1]?.draft).toBe(true);
    expect(r.pins?.[1]?.queued).toBeUndefined();
  }

  // take one by pin ID, then one by count
  let tk = await s.take(me, [p3, p2]);
  expect(tk.answers.map((a) => a.pin)).toEqual([p3]);
  expect(tk.left).toBe(2);
  expect(tk.missing).toEqual([p2]);
  tk = await s.take(me, [], 1);
  expect(tk.answers).toHaveLength(1);
  expect(tk.answers[0]).toMatchObject({ pin: p1, output: "built\nok" });
  expect(tk.left).toBe(1);
  tk = await s.take(me);
  expect(tk.answers).toHaveLength(1);
  expect(tk.answers[0]?.action).toBe("rephrase");
  expect(tk.left).toBe(0);
  // taken pins leave, a rephrase stays
  expect(pinIDs(await s.get(board))).toEqual([p2, p4]);
  // an answer is taken once
  expect((await s.take(me)).answers).toHaveLength(0);
  // a flush after an agent took: nothing the agent took can come back
  expect((await s.flush(board)).answers).toHaveLength(0);
  expect(await s.unflush(board, [{ pin: p3, revision: 1 }])).toBe(0);
});

test("TestFlushTextMarksStaleAndSource", () => {
  const text = flushText("b-1", [
    {
      pin: "p6",
      kind: "question",
      summary: "Keep?",
      action: "answer",
      revision: 1,
      pinRevision: 2,
      text: "Keep,\nbut grey",
      source: { agent: "w1", name: "Worker" },
    },
    { pin: "p7", kind: "task", summary: "Run it", action: "done", revision: 1, pinRevision: 1, output: "ok\n2 passed" },
  ]);
  for (const want of [
    `p6 question "Keep?" (relayed from w1, Worker): answer`,
    "> Keep,\n> but grey\n(answered against revision 1, now 2)\n",
    "Output:\n> ok\n> 2 passed\n",
  ]) {
    expect(text).toContain(want);
  }
});

test("TestRephraseWithDraft", async () => {
  const { s } = await open();
  const { board, pin: p } = await s.addPin(me, "decision", decision("Unclear question"));
  await s.putAnswer(board, p, { action: "rephrase", text: "What would v1 lose?" });
  const { answers } = await s.flush(board);
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ action: "rephrase", text: "What would v1 lose?" });
  let b = await s.get(board);
  // the rephrase stays with the note
  expect(b.pins).toHaveLength(1);
  expect(b.pins[0]?.rephrase?.note).toBe("What would v1 lose?");
  // The user starts typing against the old wording
  await s.putDraft(board, p, { text: "Half typed", choice: "a" });

  const { revision, stale } = await s.updatePin(me, p, { summary: "Clear question" });
  expect(revision).toBe(2);
  expect(stale).toBe(true);
  b = await s.get(board);
  const q = b.pins[0];
  expect(q).toMatchObject({ id: p, summary: "Clear question", changed: true });
  expect(q?.rephrase).toBeUndefined();
  expect(q?.previous).toMatchObject({ revision: 1, summary: "Unclear question" });
  expect(q?.previous?.options).toHaveLength(2);
  // the draft is kept against revision 1
  expect(q?.draft).toMatchObject({ revision: 1, text: "Half typed" });
  // options not given stay
  expect(q?.options).toHaveLength(2);
  await s.seen(board, p);
  expect((await s.get(board)).pins[0]?.changed).toBeUndefined();
});

test("TestQueuedAnswerSurvivesUpdate", async () => {
  const { s } = await open();
  const { board, pin: p } = await s.addPin(me, "approval", {
    summary: "Bind it",
    attachments: [{ name: "d", type: "diff", content: "+x" }],
  });
  await s.putAnswer(board, p, { action: "approve" });
  const { stale } = await s.updatePin(me, p, { detail: "more" });
  expect(stale).toBe(true);
  expect((await s.flush(board)).text).toContain("(answered against revision 1, now 2)");
});

test("TestStatusUpdateIsNotHighlighted", async () => {
  const { s } = await open();
  const { board, pin: p } = await s.addPin(me, "status", { summary: "1/5" });
  for (let i = 0; i < 3; i++) await s.updatePin(me, p, { summary: "more" });
  const q = (await s.get(board)).pins[0];
  expect(q?.revision).toBe(4);
  expect(q?.changed).toBeUndefined();
  await refused(s.updatePin(me, p, { options: [{ id: "a", label: "A" }] }), "options: a status pin doesn't take");
});

test("TestCriticalRules", async () => {
  const { s } = await open();
  const { board, pin: crit } = await s.addPin(me, "critical", { summary: "Token in the log" });
  const { pin: other } = await s.addPin(me, "status", { summary: "x" });

  await refused(s.removePins(me, [other, crit]), "critical");
  // a refused remove changes nothing
  expect((await s.get(board)).pins).toHaveLength(2);
  await refused(s.updatePin(me, crit, { summary: "never mind" }), "critical");
  await refused(s.putAnswer(board, crit, { action: "dismiss" }), "acknowledge");

  await s.putAnswer(board, crit, { action: "acknowledge", text: "rotated" });
  await s.flush(board);
  expect(pinIDs(await s.get(board))).toEqual([other]);
});

// A board stored while the kind was called leak loads with critical pins, under the same rules
test("TestLeakLoadsAsCritical", async () => {
  const { s, dir } = await open();
  const { board, pin: crit } = await s.addPin(me, "critical", { summary: "Token in the log" });
  const file = path.join(dir, "boards", board + ".json");
  const data = fs.readFileSync(file, "utf8");
  const old = data.replace(`"kind": "critical"`, `"kind": "leak"`);
  expect(old).not.toBe(data);
  fs.writeFileSync(file, old);

  const { s: s2 } = await open(dir);
  const b = await s2.get(board);
  expect(b.pins).toHaveLength(1);
  expect(b.pins[0]?.kind).toBe("critical");
  await refused(s2.removePins(me, [crit]), "critical");
  await s2.putAnswer(board, crit, { action: "acknowledge" });
  // the next write stores critical
  expect(fs.readFileSync(file, "utf8")).not.toContain("leak");
});

// A board stored with pins of a kind the library doesn't know (another version wrote it) loads with them: the
// board reads and saves, a stored answer is flushed, the user can't answer one, and the agent can't change one but
// can remove it
test("TestPinsOfAnUnknownKindLoad", async () => {
  const { s, dir } = await open();
  const { board, pin: odd } = await s.addPin(me, "status", { summary: "Pick some" });
  const { pin: answered } = await s.addPin(me, "status", { summary: "Picked" });
  const { pin: kept } = await s.addPin(me, "decision", decision("Keep?"));
  const file = path.join(dir, "boards", board + ".json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { pins: Record<string, unknown>[] };
  for (const p of raw.pins.slice(0, 2)) {
    p.kind = "html";
    p.html = "<p>pick</p>";
  }
  (raw.pins[0] as Record<string, unknown>).draft = { revision: 1, text: "half" };
  (raw.pins[1] as Record<string, unknown>).answer = { action: "answer", revision: 1, text: "a and b" };
  fs.writeFileSync(file, JSON.stringify(raw));

  const { s: s2 } = await open(dir);
  const b = await s2.get(board);
  expect(b.pins).toHaveLength(3);
  expect(b.pins[0]).toMatchObject({ id: odd, kind: "html" });
  expect(b.pins[2]?.id).toBe(kept);
  const l = await s2.list();
  expect(l).toHaveLength(1);
  expect(l[0]).toMatchObject({ pins: 3, queued: 1 });
  const r = await s2.read(me);
  expect(r.pins).toHaveLength(3);
  expect(r.pins?.[0]).toMatchObject({ kind: "html", draft: true });
  expect(r.pins?.[1]?.queued).toBe(true);
  await refused(s2.putAnswer(board, odd, { action: "dismiss" }), "a html pin takes");
  await refused(s2.updatePin(me, odd, { summary: "Other" }), `unknown kind "html"`);
  const { text } = await s2.flush(board);
  expect(text).toContain(`${answered} html "Picked": answer\n> a and b\n`);
  const { pin: next } = await s2.addPin(me, "status", { summary: "Next" });
  // the board saves with the html pin
  const saved = fs.readFileSync(file, "utf8");
  expect(saved).toContain(`"kind": "html"`);
  expect(saved).toContain(next);
  const { removed } = await s2.removePins(me, [odd]);
  expect(removed).toHaveLength(1);
  expect((await s2.get(board)).pins).toHaveLength(2);
});

test("TestRemoveHandsOverAnswer", async () => {
  const { s } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("One"));
  const { pin: p2 } = await s.addPin(me, "decision", decision("Two"));
  await s.putAnswer(board, p1, { action: "answer", choice: "b" });
  await s.putDraft(board, p2, { text: "x" });
  const { removed, answers, missing } = await s.removePins(me, [p1, p2, "p99"], "moot");
  expect(removed).toHaveLength(2);
  expect(answers).toHaveLength(1);
  expect(answers[0]).toMatchObject({ choice: "b", label: "B" });
  expect(missing).toHaveLength(1);
  // pin IDs are never reused
  expect((await s.addPin(me, "status", { summary: "x" })).pin).toBe("p3");
});

test("TestClaimAndTransfer", async () => {
  const { s } = await open();
  const { board: old, pin: p1 } = await s.addPin("old", "decision", decision("Q"));
  await s.putAnswer(old, p1, { action: "answer", text: "yes" });

  // a new session with an empty board of its own claims the board of the old one
  const empty = (await s.claim("new")).board;
  let r = await s.claim("new", old);
  expect(r).toMatchObject({ board: old, from: "old", pins: 1 });
  // the empty board of the claimant is deleted
  await refused(s.get(empty), "no board", 404);
  let b = await s.get(old);
  // the board moves whole
  expect(b.owner).toBe("new");
  expect(b.pins[0]?.answer).toBeDefined();
  // the old owner owns no board after a claim
  expect(await s.ownedBy("old")).toBe("");
  // the next pin of the old owner creates a new board
  const fresh = (await s.addPin("old", "status", { summary: "back" })).board;
  expect(fresh).not.toBe(old);

  // old now owns a board with pins: it can't claim or receive another
  await refused(s.claim("old", old), fresh);
  await refused(s.transfer("new", "old"), fresh, 409);

  const to = await s.transfer("new", "third");
  expect(to).toBe(old);
  expect((await s.get(old)).owner).toBe("third");
  expect(await s.ownedBy("new")).toBe("");
  await refused(s.transfer("new", "x"), "own no board");

  b = await s.setOwner(old, "");
  expect(b.owner).toBeUndefined();
  expect(await s.ownedBy("third")).toBe("");
  // a claim without a board creates one
  r = await s.claim("third");
  expect(r.board).not.toBe(old);
  expect(r.name).toBeUndefined();
  expect((await s.setName(r.board, "The session")).name).toBe("The session");
  expect((await s.setName(r.board, "")).name).toBeUndefined();
  await refused(s.setName(r.board, "two\nlines"), "one line");
});

test("TestPersistenceAcrossRestart", async () => {
  const { s, dir } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("Q"));
  const { pin: p2 } = await s.addPin(me, "task", { summary: "Do it" });
  await s.putAnswer(board, p1, { action: "answer", choice: "a" });
  await s.putDraft(board, p2, { text: "half" });
  await s.removePins(me, [p2]);
  await s.setName(board, "named");

  // one file per board and no temporaries left behind
  expect(names(path.join(dir, "boards"))).toEqual([board + ".json"]);
  expect(names(dir)).toEqual(["boards", "owners"]);

  const { s: s2 } = await open(dir);
  const b = await s2.get(board);
  expect(b).toMatchObject({ owner: me, name: "named" });
  expect(b.pins).toHaveLength(1);
  expect(b.pins[0]?.answer?.choice).toBe("a");
  expect(await s2.ownedBy(me)).toBe(board);
  // the pin counter is kept
  expect((await s2.addPin(me, "status", { summary: "x" })).pin).toBe("p3");
  // the queue is kept
  expect((await s2.flush(board)).text).toContain("Option: A");

  await s2.delete(board);
  expect(exists(path.join(dir, "boards", board + ".json"))).toBe(false);
});

test("TestUnflush", async () => {
  const { s } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("One"));
  const { pin: p2 } = await s.addPin(me, "decision", decision("Two"));
  const { pin: p3 } = await s.addPin(me, "decision", decision("Three"));
  await s.putAnswer(board, p1, { action: "answer", choice: "a" });
  await s.putAnswer(board, p2, { action: "rephrase", text: "clearer" });
  const { answers } = await s.flush(board);
  expect(await s.unflush(board, answers)).toBe(2);
  const b = await s.get(board);
  // pins come back in place
  expect(pinIDs(b)).toEqual([p1, p2, p3]);
  // answers are queued again
  expect(b.pins[0]?.answer).toBeDefined();
  expect(b.pins[1]?.answer).toBeDefined();
  expect(b.pins[1]?.rephrase).toBeUndefined();
  // a pin with an answer keeps it
  expect(await s.unflush(board, answers)).toBe(0);
});

test("TestCaps", async () => {
  const { s } = await open();
  await refused(s.addPin(me, "status", { summary: "x".repeat(161) }), "summary: at most 160 characters (got 161)");
  // characters, not bytes
  await s.addPin(me, "status", { summary: "ø".repeat(160) });
  await refused(s.addPin(me, "status", { summary: "two\nlines" }), "one line");
  await refused(s.addPin(me, "status", { summary: "x", detail: "x".repeat(4001) }), "detail: at most 4000");
  const opts: Option[] = Array.from({ length: 7 }, (_, i) => ({ id: String.fromCharCode(97 + i), label: "l" }));
  await refused(s.addPin(me, "decision", { summary: "x", options: opts }), "options: at most 6");
  await refused(
    s.addPin(me, "status", { summary: "x", links: [{ kind: "url", target: "javascript:alert(1)" }] }),
    "http or https",
  );
  await refused(s.addPin(me, "question", { summary: "x" }), "source: required");
  await refused(s.addPin(me, "html", { summary: "x" }), "kind");
  await refused(s.addPin(me, "status", { summary: "x" }, "n".repeat(61)), "name: at most 60");
  expect(() => parseContent("critical", { command: "ls" }, { summary: "" })).toThrowError(
    "command: a critical pin doesn't take",
  );

  const { board, pin: p } = await s.addPin(me, "decision", decision("Q"));
  await refused(s.putAnswer(board, p, { action: "answer", text: "x".repeat(4001) }), "text: at most 4000");
  await refused(s.putAnswer(board, p, { action: "answer", choice: "zzz" }), "isn't an option");
  await refused(s.putAnswer(board, p, { action: "answer" }), "an option, text or both");
  await refused(s.putAnswer(board, p, { action: "done" }), "takes answer, rephrase, dismiss");
});

test("TestImageAttachment", async () => {
  const { s, dir } = await open();
  const { file: img, data: png } = pngFile();
  const { board, pin: p } = await s.addPin(me, "approval", {
    summary: "Look",
    attachments: [{ name: "shot", type: "image", path: img }],
  });
  const a = (await s.get(board)).pins[0]?.attachments?.[0];
  expect(a?.path).toBeUndefined();
  expect(a?.size).toBe(png.length);
  const stored = await s.attachmentFile(board, p, 0);
  expect(fs.readFileSync(stored)).toHaveLength(png.length);
  expect(stored.startsWith(path.join(dir, "boards", board))).toBe(true);
  expect((await s.attachment(board, p, 0)).type).toBe("image/png");
  const txt = path.join(tempDir(), "x.png");
  fs.writeFileSync(txt, "not an image");
  await refused(
    s.addPin(me, "approval", { summary: "x", attachments: [{ name: "x", type: "image", path: txt }] }),
    "PNG, JPEG, WebP or GIF",
  );

  await s.putAnswer(board, p, { action: "approve" });
  await s.flush(board);
  // the image stays while the flush can be undone
  expect(exists(stored)).toBe(true);
});

test("TestMultipleChoices", async () => {
  const { s } = await open();
  await refused(
    s.addPin(me, "decision", { summary: "x", maxChoices: 2, options: three }),
    "maxChoices: only with multiple",
  );
  await refused(
    s.addPin(me, "decision", { summary: "x", multiple: true, maxChoices: 4, options: three }),
    "maxChoices: from 2",
  );
  await refused(
    s.addPin(me, "decision", { summary: "x", multiple: true, options: three.slice(0, 1) }),
    "multiple: needs at least 2 options",
  );
  await refused(
    s.addPin(me, "task", { summary: "x", multiple: true }),
    "multiple: a task pin doesn't take this field",
  );

  const { board, pin: multi } = await s.addPin(me, "decision", {
    summary: "Which checks?",
    multiple: true,
    maxChoices: 2,
    options: three,
  });
  const { pin: single } = await s.addPin(me, "decision", decision("One"));
  await refused(s.putAnswer(board, single, { action: "answer", choices: ["a"] }), "takes one option");
  await refused(s.putAnswer(board, multi, { action: "answer", choice: "a" }), "takes several options");
  await refused(s.putAnswer(board, multi, { action: "answer", choices: ["a", "b", "c"] }), "at most 2");
  await refused(s.putAnswer(board, multi, { action: "answer", choices: ["a", "a"] }), "appears twice");
  await refused(s.putAnswer(board, multi, { action: "answer", choices: ["z"] }), "isn't an option");
  await refused(s.putAnswer(board, multi, { action: "dismiss", choices: ["a"] }), "only with the action answer");

  // an update that takes an option away drops it from the draft
  await s.putDraft(board, multi, { choices: ["a", "c"] });
  await s.updatePin(me, multi, { options: three.slice(0, 2) });
  expect((await s.get(board)).pins[0]?.draft?.choices).toEqual(["a"]);

  await s.putAnswer(board, multi, { action: "answer", choices: ["a", "b"], text: "and lint" });
  const { text, answers } = await s.flush(board);
  expect(answers).toHaveLength(1);
  expect(answers[0]?.labels).toEqual(["A", "B"]);
  expect(answers[0]?.choices?.[0]).toBe("a");
  expect(text).toContain(`"Which checks?": answer\nOption: A\nOption: B\n> and lint\n`);
});

test("TestBadges", async () => {
  const { s } = await open();
  const { board, pin: p } = await s.addPin(me, "decision", { ...decision("Q"), badge: "blocker" });
  await refused(s.addPin(me, "decision", { summary: "x", badge: "urgent" }), "badge: one of blocker, default, later");
  await refused(s.addPin(me, "status", { summary: "x", badge: "later" }), "badge: a status pin doesn't take this field");
  await s.addPin(me, "question", { summary: "x", badge: "default", source: { agent: "w" } });

  // a badge keeps the pin in its place; pin_update changes it, an empty one takes it off
  const { pin: p2 } = await s.addPin(me, "decision", decision("R"));
  await s.updatePin(me, p, { badge: "later" });
  let b = await s.get(board);
  expect(pinIDs(b)[0]).toBe(p);
  expect(pinIDs(b)[2]).toBe(p2);
  expect(b.pins[0]?.badge).toBe("later");
  expect(b.pins[0]?.previous?.badge).toBe("blocker");
  await s.updatePin(me, p, { badge: "" });
  b = await s.get(board);
  expect(b.pins[0]?.badge).toBeUndefined();
});

test("TestListAnsweredAt", async () => {
  const { s } = await open();
  let clock = Date.UTC(2026, 11, 1, 20, 0, 0);
  const at = (): string => new Date(clock).toISOString().slice(0, 19) + "Z";
  s.now = at;
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("One"));
  const { pin: p2 } = await s.addPin(me, "decision", decision("Two"));
  // nothing queued yet
  expect((await s.list())[0]?.answeredAt).toBeUndefined();
  await s.putAnswer(board, p1, { action: "answer", choice: "a" });
  clock += 2000;
  await s.putAnswer(board, p2, { action: "answer", choice: "b" });
  // the newest answer
  expect((await s.list())[0]?.answeredAt).toBe(at());
  // replacing an answer moves it on
  clock += 1000;
  await s.putAnswer(board, p1, { action: "answer", choice: "b" });
  expect((await s.list())[0]?.answeredAt).toBe(at());
  await s.deleteAnswer(board, p1);
  await s.deleteAnswer(board, p2);
  expect((await s.list())[0]?.answeredAt).toBeUndefined();
});

test("TestListUnseen", async () => {
  const { s } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("One"));
  const { pin: p2 } = await s.addPin(me, "decision", decision("Two"));
  const { pin: st } = await s.addPin(me, "status", { summary: "1/5" });
  const unseen = async (): Promise<number | undefined> => (await s.list())[0]?.unseen;
  // two new pins, the status pin left out
  expect(await unseen()).toBe(2);
  // a new pin is unseen without the highlight; a status pin never
  const b = await s.get(board);
  expect(b.pins[0]?.unseen).toBe(true);
  expect(b.pins[0]?.changed).toBeUndefined();
  expect(b.pins[2]?.unseen).toBeUndefined();
  await s.seen(board, p1);
  await s.putAnswer(board, p2, { action: "answer", choice: "a" });
  expect(await unseen()).toBe(0);
  // an update of a status pin counts for nothing, one of an ask counts again
  await s.updatePin(me, st, { summary: "2/5" });
  expect(await unseen()).toBe(0);
  await s.updatePin(me, p1, { summary: "One, clearer" });
  expect(await unseen()).toBe(1);
  // a taken-back answer is the pin as it was: seen
  await s.deleteAnswer(board, p2);
  expect(await unseen()).toBe(1);
});

test("TestLargeThreshold", () => {
  // 2,000 characters are not large (characters, not bytes)
  expect(large({ text: "é".repeat(LARGE_ANSWER) })).toBe(false);
  // text and output count together
  expect(large({ text: "x".repeat(1000), output: "y".repeat(1001) })).toBe(true);
});

test("TestLargeAnswerSavedAtFlush", async () => {
  const { s, dir } = await open();
  const { board, pin: p1 } = await s.addPin(me, "task", { summary: "Run the tests", command: "go test", paste: true });
  const { pin: p2 } = await s.addPin(me, "decision", decision("Small"));
  const big = "line of output\n".repeat(200);
  await s.putAnswer(board, p1, { action: "done", output: big });
  await s.putAnswer(board, p2, { action: "answer", choice: "a" });

  const { text, answers } = await s.flush(board);
  let file = path.join(dir, "answers", board, "p1-r1.txt");
  let data = fs.readFileSync(file, "utf8");
  expect(data).toBe("Output:\n" + big);
  expect(answers).toHaveLength(2);
  expect(answers[0]).toMatchObject({ file, size: data.length });
  expect(answers[0]?.output).toBeUndefined();
  expect(text).toBe(
    `Pinboard answers (2), board ${board}:\n\n` +
      `p1 task "Run the tests": done, 3.0 kB of output in ${file}\n\n` +
      `p2 decision "Small": answer\nOption: A\n`,
  );
  // a delivered large answer leaves the board
  expect((await s.list())[0]).toMatchObject({ queued: 0, pins: 0 });
  let r = await s.read(me);
  expect(r.files).toEqual([{ pin: p1, revision: 1, path: file, size: data.length }]);

  // a failed send puts the answer back in full and deletes the file
  expect(await s.unflush(board, answers)).toBe(2);
  expect(exists(file)).toBe(false);
  const tk = await s.take(me, [p1], 0, true);
  expect(tk.answers).toHaveLength(1);
  expect(tk.answers[0]?.output).toBe(big);
  expect(tk.answers[0]?.file).toBeUndefined();
  // inline writes no file
  r = await s.read(me);
  expect(r.files).toBeUndefined();

  // board_take saves a large answer it takes to a file and hands over path, size and head
  const { pin: p3 } = await s.addPin(me, "decision", decision("Long answer"));
  await s.putAnswer(board, p3, { action: "answer", text: "line of text\n".repeat(200) });
  const a = (await s.take(me, [p3])).answers[0];
  file = path.join(dir, "answers", board, p3 + "-r1.txt");
  data = fs.readFileSync(file, "utf8");
  expect(a).toMatchObject({
    file,
    size: data.length,
    head: "Text:\n" + "line of text\n".repeat(7).slice(0, -1),
  });
  expect(a?.text).toBeUndefined();
  fs.rmSync(file);
  // board_read lists only files on disk
  r = await s.read(me);
  expect(r.files).toBeUndefined();
});

test("TestAnswerFileSectionsAndDelete", async () => {
  const { s, dir } = await open();
  const { board, pin: p } = await s.addPin(me, "task", { summary: "Run it", paste: true });
  await s.putAnswer(board, p, { action: "done", text: "see output", output: "a".repeat(2000) });
  const a = (await s.take(me)).answers[0];
  expect(fs.readFileSync(a?.file ?? "", "utf8")).toBe("Text:\nsee output\n\nOutput:\n" + "a".repeat(2000) + "\n");
  expect(a?.text).toBeUndefined();
  expect(a?.output).toBeUndefined();
  // a large answer pin_remove hands over comes in full
  const { pin: p2 } = await s.addPin(me, "decision", decision("Gone"));
  await s.putAnswer(board, p2, { action: "answer", text: "x".repeat(2500) });
  const { answers } = await s.removePins(me, [p2]);
  expect(answers).toHaveLength(1);
  expect(answers[0]?.text).toHaveLength(2500);
  await s.delete(board);
  // the files of a deleted board go with it
  expect(names(path.join(dir, "answers", board))).toEqual([]);
});

test("TestStatusDismiss", async () => {
  const { s } = await open();
  const { board, pin: st } = await s.addPin(me, "status", { summary: "3/5 green", detail: "unit" });
  const { pin: q } = await s.addPin(me, "decision", decision("Q"));
  await s.putAnswer(board, st, { action: "dismiss", text: "seen it" });
  let b = await s.get(board);
  // a dismissed status pin leaves the board at once
  expect(pinIDs(b)).toEqual([q]);
  // a status dismiss queues nothing
  expect((await s.list())[0]?.queued).toBe(0);
  expect((await s.flush(board)).text).toBe("");
  await refused(s.deleteAnswer(board, st), "no pin");

  // pin_update pins it again as a fresh status, with the content it had plus the update
  let r = await s.updatePin(me, st, { summary: "4/5 green" });
  expect(r).toEqual({ revision: 2, stale: false, repinned: true });
  b = await s.get(board);
  // repinned in its place by ID
  expect(pinIDs(b)).toEqual([st, q]);
  const p = b.pins[0];
  expect(p).toMatchObject({ id: st, summary: "4/5 green", detail: "unit" });
  expect(p?.previous).toBeUndefined();
  expect(p?.answer).toBeUndefined();
  expect(p?.changed).toBeUndefined();
  expect(p?.unseen).toBeUndefined();
  // the repinned pin leaves the dismissed list
  expect(b.dismissed ?? []).toHaveLength(0);
  r = await s.updatePin(me, st, { summary: "5/5 green" });
  // an update of a pin on the board is no repin
  expect(r.repinned).toBe(false);

  // pin_remove of a dismissed status pin forgets it
  await s.putAnswer(board, st, { action: "dismiss" });
  const { removed, missing } = await s.removePins(me, [st], "done");
  expect(removed).toHaveLength(1);
  expect(missing).toHaveLength(0);
  await refused(s.updatePin(me, st, { summary: "x" }), "no pin");

  // the board keeps the latest CAPS.dismissed
  for (let i = 0; i < CAPS.dismissed + 3; i++) {
    const { pin } = await s.addPin(me, "status", { summary: "s" });
    await s.putAnswer(board, pin, { action: "dismiss" });
  }
  expect((await s.get(board)).dismissed).toHaveLength(CAPS.dismissed);
});

// Breaks the save under each operation in turn. The Go test put a plain file in place of the boards directory, or
// a directory in place of the board file; here the storage refuses the writes, since the store reads the board
// from disk for every operation and a broken directory would fail the read before anything was staged. The call
// fails, every file is as it was, and once the break is mended the answers are still queued.
test("TestFailedSaveChangesNothing", async () => {
  const dir = tempDir();
  const boards = path.join(dir, "boards");
  // "dir" fails every write under the boards directory; "file" only the save of one board, after the staging
  // "remove" fails every remove under the boards directory
  let broken: "" | "dir" | "file" | "remove" = "";
  let brokenFile = "";
  const under = (p: string): boolean => p.startsWith(boards + path.sep);
  const failing = (write: boolean, target: string): void => {
    if ((write && under(target)) || (broken === "file" && target === brokenFile)) {
      throw new Error(`write refused: ${target}`);
    }
  };
  const storage: Storage = {
    ...nodeStorage,
    write: async (p, text, c) => (failing(broken === "dir", p), nodeStorage.write(p, text, c)),
    copy: async (from, to) => (failing(broken === "dir", to), nodeStorage.copy(from, to)),
    remove: async (p, c) => (failing(broken === "remove", p), nodeStorage.remove(p, c)),
  };
  const { s } = await open(dir, {}, storage);
  const { file: img, data: png } = pngFile();
  const img2 = path.join(tempDir(), "b.gif");
  fs.writeFileSync(img2, Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(50)]));
  const shot = (file: string): Attachment[] => [{ name: "shot", type: "image", path: file }];

  const { board, pin: p1 } = await s.addPin(me, "decision", decision("Answered"));
  const { pin: p2 } = await s.addPin(me, "task", { summary: "Rephrase me" });
  const { pin: p3 } = await s.addPin(me, "approval", { summary: "Look", attachments: shot(img) });
  const { pin: p4 } = await s.addPin(me, "status", { summary: "Status" });
  const { pin: p5 } = await s.addPin(me, "decision", decision("Draft"));
  const { pin: p6 } = await s.addPin(me, "task", { summary: "Long", paste: true });
  const { pin: p7 } = await s.addPin(me, "decision", decision("Stays flushed"));
  await s.putAnswer(board, p1, { action: "answer", choice: "a" });
  await s.putAnswer(board, p2, { action: "rephrase", text: "clearer" });
  await s.putAnswer(board, p6, { action: "done", output: "out\n".repeat(600) });
  await s.putDraft(board, p5, { choice: "b" });
  const { board: other } = await s.addPin("agent-2", "status", { summary: "Other" });
  let empty = (await s.claim("agent-4")).board;
  // an earlier flush whose send failed, so the board keeps p1, p2 and p6 as flushed for the unflush below
  let flushed: AnswerOut[] = (await s.flush(board)).answers;
  expect(await s.unflush(board, flushed)).toBe(3);
  // p7 stays among the flushed pins all along, so a failed save has flushed pins to keep
  await s.putAnswer(board, p7, { action: "answer", choice: "b" });
  flushed = (await s.flush(board)).answers.slice(0, 3);

  brokenFile = path.join(boards, board + ".json");
  let events = 0;
  s.onChange = () => events++;
  /** Every file under the state directory with its content, the markers of new boards aside. */
  const snapshot = (): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (path.dirname(p) !== path.join(dir, "owners")) out[path.relative(dir, p)] = fs.readFileSync(p, "latin1");
      }
    };
    walk(dir);
    return out;
  };
  const failsWith = async (how: "dir" | "file" | "remove", name: string, call: () => Promise<unknown>): Promise<void> => {
    const before = snapshot();
    const n = (await s.list()).length;
    expect(before[path.join("boards", board + ".json")], name).toContain(`"flushed": [`);
    broken = how;
    events = 0;
    const err: unknown = await call().then(
      () => undefined,
      (e: unknown) => e,
    );
    broken = "";
    // a failed save, and no refusal
    expect(err, name).toBeInstanceOf(Error);
    expect(err, name).not.toBeInstanceOf(BoardError);
    expect(events, `${name}: a failed save reported changes`).toBe(0);
    // every board, image and answer file is as it was, and nothing was left behind
    expect(snapshot(), name).toEqual(before);
    expect((await s.list()).length, name).toBe(n);
    expect(new Uint8Array(fs.readFileSync(await s.attachmentFile(board, p3, 0))), name).toEqual(png);
    expect(names(path.join(boards, board)), name).toHaveLength(1);
  };
  const fails = (name: string, call: () => Promise<unknown>): Promise<void> => failsWith("dir", name, call);

  await fails("unflush", () => s.unflush(board, flushed));
  // after a failed unflush the next one restores them
  expect(await s.unflush(board, flushed)).toBe(3);
  await fails("pin", () => s.addPin(me, "status", { summary: "New" }));
  await failsWith("file", "pin with an image", () =>
    s.addPin(me, "approval", { summary: "New", attachments: shot(img2) }),
  );
  await fails("first pin", () => s.addPin("agent-3", "status", { summary: "New" }));
  await fails("first pin with an image", () =>
    s.addPin("agent-3", "approval", { summary: "New", attachments: shot(img2) }),
  );
  await fails("update", () => s.updatePin(me, p2, { summary: "Clearer" }));
  await failsWith("file", "update with an image", () => s.updatePin(me, p3, { attachments: shot(img2) }));
  await fails("remove", () => s.removePins(me, [p1, p3], "stale"));
  await fails("draft", () => s.putDraft(board, p5, { text: "typed" }));
  await fails("delete draft", () => s.deleteDraft(board, p5));
  await fails("answer", () => s.putAnswer(board, p5, { action: "answer", choice: "a" }));
  await fails("dismiss", () => s.putAnswer(board, p4, { action: "dismiss" }));
  await fails("take back", () => s.deleteAnswer(board, p1));
  await fails("seen", () => s.seen(board, p3));
  await fails("name", () => s.setName(board, "Named"));
  await fails("owner", () => s.setOwner(board, "agent-3"));
  await fails("claim", () => s.claim("agent-3"));
  await fails("claim a board", () => s.claim("agent-3", board));
  await fails("transfer", () => s.transfer(me, "agent-3"));
  // the new owner has an empty board and lets go of it before it takes the other: that board is gone, and
  // nothing else changed
  for (const [name, call] of [
    ["claim by the owner of an empty board", () => s.claim("agent-4", board)],
    ["transfer to the owner of an empty board", () => s.transfer(me, "agent-4")],
    ["owner with an empty board", () => s.setOwner(board, "agent-4")],
  ] as const) {
    const before = snapshot();
    delete before[path.join("boards", empty + ".json")];
    broken = "file";
    events = 0;
    const err: unknown = await call().catch((e: unknown) => e);
    broken = "";
    expect(err, name).toBeInstanceOf(Error);
    expect(err, name).not.toBeInstanceOf(BoardError);
    expect(snapshot(), name).toEqual(before);
    expect(events, name).toBe(1);
    expect(await s.ownedBy("agent-4"), name).toBe("");
    empty = (await s.claim("agent-4")).board;
  }
  await fails("flush", () => s.flush(board));
  await fails("take", () => s.take(me));
  // a remove that fails: the board stays with everything beside it
  await failsWith("remove", "delete", () => s.delete(board));
  expect(await s.get(other)).toBeDefined();
  expect(await s.get(empty)).toBeDefined();

  // a failed take or flush saved no answer files
  expect(names(path.join(dir, "answers", board))).toHaveLength(0);
  // the answers are still queued after the failed take and flush
  const tk = await s.take(me, [], 0, true);
  expect(tk.answers).toHaveLength(3);
  expect(tk.answers[0]).toMatchObject({ pin: p1, choice: "a" });
  expect(tk.answers[1]?.text).toBe("clearer");
  expect(tk.answers[2]?.output).toHaveLength(2400);
});

test("TestFlushTextOfLargeAnswerKeepsOptionAndRevision", async () => {
  const { s, dir } = await open();
  const { board, pin: p } = await s.addPin(me, "decision", {
    summary: "Which?",
    multiple: true,
    options: [
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta" },
      { id: "c", label: "Gamma" },
    ],
  });
  await s.putAnswer(board, p, { action: "answer", choices: ["a", "c"], text: "x".repeat(2100) });
  await s.updatePin(me, p, { summary: "Which one?" });
  const { text } = await s.flush(board);
  expect(text).toBe(
    `Pinboard answers (1), board ${board}:\n\n` +
      `p1 decision "Which one?": answer, 2.1 kB of text in ${path.join(dir, "answers", board, "p1-r1.txt")}\n` +
      "Option: Alpha\nOption: Gamma\n(answered against revision 1, now 2)\n",
  );
});

test("TestImagePathMustBeARegularFileWithinTheCap", async () => {
  const { s } = await open();
  const shot = (file: string): Content => ({
    summary: "Look",
    attachments: [{ name: "shot", type: "image", path: file }],
  });
  await refused(s.addPin(me, "approval", shot(tempDir())), "attachments[0].path: a regular file");
  if (exists("/dev/zero")) {
    await refused(s.addPin(me, "approval", shot("/dev/zero")), "attachments[0].path: a regular file");
  }
  const big = pngFile(CAPS.imageBytes).file;
  await refused(s.addPin(me, "approval", shot(big)), "attachments[0].path: at most 5242880 bytes");
  // a refused pin leaves no board
  expect(await s.list()).toHaveLength(0);
});

// What an agent took, removed or updated after a flush stays out of the queue when the unflush of that flush comes
test("TestUnflushLeavesWhatTheAgentHandled", async () => {
  const { s } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("Taken"));
  const { pin: p2 } = await s.addPin(me, "task", { summary: "Rephrase, then taken" });
  const { pin: p3 } = await s.addPin(me, "task", { summary: "Rephrase, then removed" });
  const { pin: p4 } = await s.addPin(me, "task", { summary: "Rephrase, then updated" });
  const { pin: p5 } = await s.addPin(me, "decision", decision("Untouched"));
  await s.putAnswer(board, p1, { action: "answer", choice: "a" });
  for (const p of [p2, p3, p4]) await s.putAnswer(board, p, { action: "rephrase", text: "clearer" });
  await s.putAnswer(board, p5, { action: "answer", choice: "b" });
  const { answers } = await s.flush(board);
  expect(await s.unflush(board, answers)).toBe(5);
  expect((await s.take(me, [p1, p2])).answers).toHaveLength(2);
  const { answers: answers2 } = await s.flush(board);
  await s.removePins(me, [p3], "moot");
  await s.updatePin(me, p4, { summary: "Clearer now" });

  // the unflush of the second flush, then a replay of the first: only the untouched answer comes back
  expect(await s.unflush(board, answers2)).toBe(1);
  expect(await s.unflush(board, answers)).toBe(0);
  const b = await s.get(board);
  expect(pinIDs(b)).toEqual([p2, p4, p5]);
  expect(b.pins[0]?.answer).toBeUndefined();
  expect(b.pins[0]?.rephrase).toBeDefined();
  expect(b.pins[1]?.answer).toBeUndefined();
  expect(b.pins[2]?.answer).toBeDefined();
});

test("TestUpdateDropsImagesOfEarlierRevisions", async () => {
  const { s, dir } = await open();
  const shot: Attachment = { name: "shot", type: "image", path: pngFile().file };
  const { board, pin: p } = await s.addPin(me, "approval", { summary: "Look", attachments: [shot, shot, shot] });
  const stored = (): string => names(path.join(dir, "boards", board)).join(" ");
  expect(stored()).toBe("p1.0.r1 p1.1.r1 p1.2.r1");
  // an update with one image at index 1
  await s.updatePin(me, p, { attachments: [{ name: "note", type: "text", content: "x" }, shot] });
  expect(stored()).toBe("p1.1.r2");
  // an update of another field keeps the image
  await s.updatePin(me, p, { summary: "Look again" });
  expect(stored()).toBe("p1.1.r2");
  expect(await s.attachmentFile(board, p, 1)).toBe(path.join(dir, "boards", board, "p1.1.r2"));
  // an update without images
  await s.updatePin(me, p, { attachments: [] });
  expect(stored()).toBe("");
});

test("TestOpenSkipsUnreadableBoard", async () => {
  const { s, dir } = await open();
  const { board } = await s.addPin(me, "status", { summary: "Kept" });
  // a directory under the name of a board file can't be read as one
  fs.mkdirSync(path.join(dir, "boards", "b-unread.json"));
  const logged: string[] = [];
  const { s: s2 } = await open(dir, { log: (line) => logged.push(line) });
  const l = await s2.list();
  expect(l.map((b) => b.id)).toEqual([board]);
  expect(logged.join("\n")).toContain("skipping");
  expect(logged.join("\n")).toContain("b-unread.json");
});

test("TestOneLineFields", async () => {
  const { s } = await open();
  const two = "one\ntwo";
  const source = { agent: "w1" };
  const cases: Record<string, Content> = {
    "options[0].id": { summary: "x", source, options: [{ id: two, label: "A" }] },
    "options[0].label": { summary: "x", source, options: [{ id: "a", label: "A\r\nB" }] },
    "source.agent": { summary: "x", source: { agent: two } },
    "source.name": { summary: "x", source: { agent: "w1", name: two } },
    "source.transcript": { summary: "x", source: { agent: "w1", transcript: two } },
    "links[0].target": { summary: "x", source, links: [{ kind: "file", target: two }] },
    "links[0].label": { summary: "x", source, links: [{ kind: "file", target: "a", label: two }] },
  };
  for (const [field, c] of Object.entries(cases)) {
    await refused(s.addPin(me, "question", c), field + ": one line");
  }
  await refused(
    s.addPin(me, "approval", { summary: "x", attachments: [{ name: two, type: "text", content: "c" }] }),
    "attachments[0].name: one line",
  );
  await refused(s.addPin(me, "status", { summary: "x" }, two), "name: one line");
  const { board, pin: p } = await s.addPin(me, "status", { summary: "x" });
  await refused(s.removePins(me, [p], two), "reason: one line");
  await refused(s.transfer(me, two), "agent: one line");
  await refused(s.setOwner(board, two), "agent: one line");
  await refused(s.setName(board, two), "name: one line");
});

test("TestMaxChoicesZeroIsRefused", () => {
  expect(() => parseContent("decision", { maxChoices: 0 }, { summary: "" })).toThrowError("maxChoices: from 2");
  parseContent("decision", { maxChoices: null }, { summary: "" });
});

// The pins of a flush are in the board file, so an unflush by a store opened later restores them all
test("TestUnflushAfterRestart", async () => {
  let { s, dir } = await open();
  const { board, pin: p1 } = await s.addPin(me, "decision", decision("Answered"));
  const { pin: p2 } = await s.addPin(me, "task", { summary: "Rephrase" });
  const { pin: p3 } = await s.addPin(me, "task", { summary: "Long", paste: true });
  const { pin: p4 } = await s.addPin(me, "decision", decision("Taken after the restart"));
  const { pin: p5 } = await s.addPin(me, "decision", decision("Open"));
  const big = "out\n".repeat(600);
  await s.putAnswer(board, p1, { action: "answer", choice: "a" });
  await s.putAnswer(board, p2, { action: "rephrase", text: "clearer" });
  await s.putAnswer(board, p3, { action: "done", output: big });
  await s.putAnswer(board, p4, { action: "rephrase", text: "again" });
  const { answers } = await s.flush(board);
  // the board a host shows holds no flushed pins
  expect((await s.get(board)).flushed).toBeUndefined();

  ({ s } = await open(dir));
  // nothing is queued after the flush
  expect((await s.take(me, [p4])).answers).toHaveLength(0);
  await s.updatePin(me, p4, { summary: "Clearer" });
  ({ s } = await open(dir));
  expect(await s.unflush(board, answers)).toBe(3);
  const b = await s.get(board);
  expect(pinIDs(b)).toEqual([p1, p2, p3, p4, p5]);
  expect(b.pins[0]?.answer?.choice).toBe("a");
  expect(b.pins[1]?.answer?.action).toBe("rephrase");
  expect(b.pins[1]?.rephrase).toBeUndefined();
  expect(b.pins[2]?.answer?.output).toBe(big);
  expect(b.pins[3]?.answer).toBeUndefined();
  // the unflush left no answer files
  expect(names(path.join(dir, "answers", board))).toHaveLength(0);
  // the board file holds no flushed pins any more
  expect(fs.readFileSync(path.join(dir, "boards", board + ".json"), "utf8")).not.toContain(`"flushed"`);
  // the next flush replaces what the one before kept, and a take clears it
  await s.flush(board);
  await s.putAnswer(board, p2, { action: "rephrase", text: "once more" });
  await s.take(me, [], 0, true);
  ({ s } = await open(dir));
  // p2 was taken by the agent since
  expect(await s.unflush(board, answers)).toBe(2);
});

test("TestClaimKeepsAnswerFilesOfTheEmptiedBoard", async () => {
  const { s, dir } = await open();
  const { board: old } = await s.addPin("old", "status", { summary: "Theirs" });
  let { board, pin: p } = await s.addPin(me, "task", { summary: "Long", paste: true });
  await s.putAnswer(board, p, { action: "done", output: "out\n".repeat(600) });
  const file = (await s.take(me)).answers[0]?.file ?? "";
  await s.claim(me, old);
  // the emptied board is deleted
  await refused(s.get(board), "no board");
  // the answer file handed over stays
  expect(exists(file)).toBe(true);
  await s.delete(old);
  ({ board, pin: p } = await s.addPin(me, "task", { summary: "Long", paste: true }));
  await s.putAnswer(board, p, { action: "done", output: "out\n".repeat(600) });
  await s.take(me);
  await s.delete(board);
  // deleting a board deletes its answer files
  expect(names(path.join(dir, "answers", board))).toEqual([]);
});

// An update takes a limit on the choices off with maxChoices: null or by turning multiple off
test("TestUpdateTakesMaxChoicesOff", async () => {
  const { s } = await open();
  const limited = (): Promise<{ board: string; pin: string }> =>
    s.addPin(me, "decision", { summary: "Which?", multiple: true, maxChoices: 3, options: three });
  const content = async (board: string, id: string): Promise<Content | undefined> =>
    (await s.get(board)).pins.find((p) => p.id === id);

  const { board, pin: first } = await limited();
  await s.updatePin(me, first, { maxChoices: null });
  // maxChoices: null takes the limit off
  let c = await content(board, first);
  expect(c?.maxChoices).toBeUndefined();
  expect(c?.multiple).toBe(true);

  let p = (await limited()).pin;
  await refused(s.updatePin(me, p, { maxChoices: 0 }), "null in an update");
  await refused(s.updatePin(me, p, { multiple: false, maxChoices: 2 }), "maxChoices: only with multiple");
  await s.updatePin(me, p, { multiple: false });
  // multiple: false takes the limit off
  c = await content(board, p);
  expect(c?.maxChoices).toBeUndefined();
  expect(c?.multiple).toBeUndefined();

  // fewer options than the limit: the refusal names the ways out, and each works
  p = (await limited()).pin;
  await refused(s.updatePin(me, p, { options: three.slice(0, 2) }), "null for no limit");
  await s.updatePin(me, p, { options: three.slice(0, 2), maxChoices: null });
  c = await content(board, p);
  expect(c?.maxChoices).toBeUndefined();
  expect(c?.options).toHaveLength(2);
  p = (await limited()).pin;
  await s.updatePin(me, p, { options: three.slice(0, 2), maxChoices: 2 });
  expect((await content(board, p))?.maxChoices).toBe(2);
});

// Open finishes a claim a process was stopped in: of the boards of one owner, the one with pins that changed last
// keeps the owner, an empty one is deleted with its answer files kept, and another with pins loses the owner in
// its file
test("TestOpenFinishesAClaim", async () => {
  let { s, dir } = await open();
  const { board: a } = await s.addPin("old", "status", { summary: "Theirs" });
  const { board: empty, pin: p } = await s.addPin(me, "task", { summary: "Long", paste: true });
  await s.putAnswer(empty, p, { action: "done", output: "out\n".repeat(600) });
  const answer = (await s.take(me)).answers[0]?.file ?? "";
  const { board: b } = await s.addPin("third", "status", { summary: "A second board with pins" });
  // the order of the IDs would pick the other one
  const [loser, winner] = [a, b].sort() as [string, string];
  const own = (board: string, createdAt: string): void => {
    const file = path.join(dir, "boards", board + ".json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    raw.owner = me;
    raw.createdAt = createdAt;
    fs.writeFileSync(file, JSON.stringify(raw));
  };

  for (let i = 0; i < 20; i++) {
    own(winner, "2026-01-01T00:00:01Z");
    own(loser, "2026-01-01T00:00:02Z");
    ({ s } = await open(dir));
    // the board made first, whatever its pins and its last change
    expect(await s.ownedBy(me)).toBe(winner);
  }
  // the empty board is deleted, with its file
  await refused(s.get(empty), "no board");
  expect(exists(path.join(dir, "boards", empty + ".json"))).toBe(false);
  // the answer file handed over stays
  expect(exists(answer)).toBe(true);
  // the other board with pins has no owner
  expect((await s.get(loser)).owner).toBeUndefined();
  expect(await s.list()).toHaveLength(2);
  // the owner is off in the file too: it stays off once the winner is gone
  await s.delete(winner);
  expect(await (await open(dir)).s.ownedBy(me)).toBe("");
});

// The Go core wrote the claimed board and then failed to delete the empty one. Here the claimer lets go of its
// empty board before it takes the other, so a delete that fails refuses the claim with everything as it was. The
// branch of the Go test is reached at open, where an empty board that lost and can't be deleted loses its owner.
test("TestClaimWithAnUndeletableEmptyBoard", async () => {
  const dir = tempDir();
  let stuck = "";
  const logged: string[] = [];
  const storage: Storage = {
    ...nodeStorage,
    remove: async (p, c) => {
      if (p === stuck) throw new Error("remove refused");
      return nodeStorage.remove(p, c);
    },
  };
  const options = { log: (line: string): void => void logged.push(line) };
  let { s } = await open(dir, options, storage);
  const { board: claimed } = await s.addPin("old", "status", { summary: "Theirs" });
  const empty = (await s.claim(me)).board;
  const file = path.join(dir, "boards", empty + ".json");
  stuck = file;
  const err: unknown = await s.claim(me, claimed).catch((e: unknown) => e);
  expect(err).not.toBeInstanceOf(BoardError);
  expect((err as Error).message).toBe(`deleting board ${empty}: remove refused`);
  expect(await s.ownedBy(me)).toBe(empty);
  expect(await s.ownedBy("old")).toBe(claimed);

  // both boards with one owner, as a process that died in a claim of the Go core left them
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "boards", claimed + ".json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(dir, "boards", claimed + ".json"), JSON.stringify({ ...raw, owner: me, createdAt: "2020-01-01T00:00:00Z" }));
  ({ s } = await open(dir, options, storage));
  expect(logged.join("\n")).toContain(`deleting board ${empty}: remove refused`);
  expect(await s.ownedBy(me)).toBe(claimed);
  // the file that can't be deleted is a board without an owner
  expect((await s.get(empty)).owner).toBeUndefined();
  expect(await s.list()).toHaveLength(2);
});

// Not in the Go tests: the store is the only thing between a caller and the file system.
test("a board ID is no path", async () => {
  const { s, dir } = await open();
  fs.writeFileSync(path.join(dir, "outside.json"), JSON.stringify({ id: "../outside", pins: [] }));
  await refused(s.get("../outside"), "no board", 404);
  await refused(s.claim(me, "../outside"), "no board", 404);
});
