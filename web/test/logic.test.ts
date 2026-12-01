// The board rules of src/logic.ts against the contract fixture. Run: npm test (Node 24 strips the types).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { answerFrom, canSend, draftEmpty, isBehind, queuedCount, queuedLine, waitingCount } from "../src/logic.ts";
import type { Board, Pin } from "../src/types.ts";

const board = JSON.parse(readFileSync(new URL("../../docs/fixtures/board.json", import.meta.url), "utf8")) as Board;
const pin = (id: string) => board.pins.find((p) => p.id === id)!;

test("counts on the fixture", () => {
  assert.equal(queuedCount(board), 1);
  assert.equal(waitingCount(board), board.pins.length - 1);
});

test("a draft against an earlier revision is behind", () => {
  assert.equal(isBehind(pin("p6").draft, pin("p6")), true);
  assert.equal(isBehind(pin("p5").draft, pin("p5")), false);
  assert.equal(isBehind(undefined, pin("p6")), false);
});

test("what each kind can send", () => {
  assert.equal(canSend(pin("p1"), "answer", { revision: 1 }), "pick an option or type an answer");
  assert.equal(canSend(pin("p1"), "answer", { revision: 1, choice: "files" }), null);
  assert.equal(canSend(pin("p8"), "answer", { revision: 1, text: "later" }), null);
  assert.equal(canSend(pin("p2"), "dismiss", undefined), "a leak takes no dismiss");
  assert.equal(canSend(pin("p2"), "acknowledge", undefined), null);
  assert.equal(canSend(pin("p3"), "dismiss", undefined), null);
  assert.equal(canSend(pin("p5"), "done", undefined), null);
  assert.equal(canSend(pin("p5"), "answer", { revision: 1 }), "type what you did instead");
  assert.equal(canSend(pin("p7"), "answer", { revision: 1, value: [] }), null);
  assert.equal(canSend(pin("p1"), "answer", { revision: 1, text: "x".repeat(4001) }), "text is over 4000 characters");
});

test("answers carry only the fields of their action, against the draft revision", () => {
  const q = pin("p6");
  assert.deepEqual(answerFrom(q, "answer", { revision: 1, text: " Keep ", choice: "keep" }), { revision: 1, action: "answer", text: "Keep", choice: "keep" });
  assert.deepEqual(answerFrom(q, "answer", { revision: 2, choice: "gone" }), { revision: 2, action: "answer" });
  assert.deepEqual(answerFrom(q, "dismiss", { revision: 1, text: "x" }), { revision: 1, action: "dismiss" });
  assert.deepEqual(answerFrom(q, "rephrase", undefined, "  why? "), { revision: 2, action: "rephrase", text: "why?" });
  assert.deepEqual(answerFrom(q, "rephrase", undefined, ""), { revision: 2, action: "rephrase" });
  const t = pin("p5");
  assert.deepEqual(answerFrom(t, "done", { revision: 1, output: "ok\n", text: "" }), { revision: 1, action: "done", output: "ok\n" });
  assert.deepEqual(answerFrom(t, "answer", { revision: 1, output: "ok", text: "couldn't" }), { revision: 1, action: "answer", text: "couldn't" });
  assert.deepEqual(answerFrom(pin("p7"), "answer", { revision: 1, value: ["pind"] }), { revision: 1, action: "answer", value: ["pind"] });
});

test("queued line names the option label", () => {
  const p = pin("p1");
  assert.equal(queuedLine(p, p.answer!), "Answer · One file per board · Files. Keep it simple.");
  assert.equal(queuedLine(pin("p2"), { revision: 1, action: "acknowledge" }), "Acknowledged");
});

test("empty drafts", () => {
  assert.equal(draftEmpty(undefined), true);
  assert.equal(draftEmpty({ revision: 1, text: "  " }), true);
  assert.equal(draftEmpty({ revision: 1, value: [] }), false);
  assert.equal(draftEmpty({ revision: 1, choice: "a" }), false);
});

test("every pin in the fixture is a known kind with its fields", () => {
  for (const p of board.pins as Pin[]) assert.ok(p.id && p.kind && p.summary && p.revision >= 1, p.id);
});
