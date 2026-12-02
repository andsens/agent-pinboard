// The board rules of shared/board/logic.ts against the contract fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";
import { ago, answerFrom, badgeOf, canSend, draftEmpty, isBehind, isMulti, leadIn, picked, queuedCount, queuedLine, sections, shownDraft, tickDraft, togglePick, waitingCount } from "../shared/board/logic";
import { unknownKind } from "../shared/board/pin-ui";
import type { Board, Pin } from "../shared/board/types";

const board = JSON.parse(readFileSync(new URL("../../docs/fixtures/board.json", import.meta.url), "utf8")) as Board;
const pin = (id: string) => board.pins.find((p) => p.id === id)!;

test("counts on the fixture", () => {
  assert.equal(queuedCount(board), 1);
  assert.equal(waitingCount(board), board.pins.length - 2);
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
  assert.equal(canSend(pin("p2"), "dismiss", undefined), "a critical pin takes no dismiss");
  assert.equal(canSend(pin("p2"), "acknowledge", undefined), null);
  assert.equal(canSend(pin("p3"), "dismiss", undefined), null);
  assert.equal(canSend(pin("p5"), "done", undefined), null);
  assert.equal(canSend(pin("p5"), "answer", { revision: 1 }), "type what you did instead");
  assert.equal(canSend(pin("p1"), "answer", { revision: 1, text: "x".repeat(4001) }), "text is over 4000 characters");
});

test("answers carry the typed text and only the other fields of their action, against the draft revision", () => {
  const q = pin("p6");
  assert.deepEqual(answerFrom(q, "answer", { revision: 1, text: " Keep ", choice: "keep" }), { revision: 1, action: "answer", text: "Keep", choice: "keep" });
  assert.deepEqual(answerFrom(q, "answer", { revision: 2, choice: "gone" }), { revision: 2, action: "answer" });
  assert.deepEqual(answerFrom(q, "dismiss", { revision: 1, text: "x", choice: "keep" }), { revision: 1, action: "dismiss", text: "x" });
  assert.deepEqual(answerFrom(q, "rephrase", { revision: 2, text: "  why? " }), { revision: 2, action: "rephrase", text: "why?" });
  assert.deepEqual(answerFrom(q, "rephrase", undefined), { revision: 2, action: "rephrase" });
  assert.deepEqual(answerFrom(pin("p4"), "reject", { revision: 1, text: "not now" }), { revision: 1, action: "reject", text: "not now" });
  const t = pin("p5");
  assert.deepEqual(answerFrom(t, "done", { revision: 1, output: "ok\n", text: "" }), { revision: 1, action: "done", output: "ok\n" });
  assert.deepEqual(answerFrom(t, "answer", { revision: 1, output: "ok", text: "couldn't" }), { revision: 1, action: "answer", text: "couldn't" });
});

test("queued line names the option label", () => {
  const p = pin("p1");
  assert.equal(queuedLine(p, p.answer!), "Answer · One file per board · Files. Keep it simple.");
  assert.equal(queuedLine(pin("p2"), { revision: 1, action: "acknowledge" }), "Dismissed");
  assert.equal(queuedLine(p, p.answer!, false), "Answer · Files. Keep it simple.");
});

test("sections: critical pins up top, status newest first at the bottom, the rest in board order", () => {
  const s = sections(board.pins);
  assert.deepEqual(s.important.map((p) => p.id), ["p2"]);
  assert.deepEqual(s.main.map((p) => p.id), ["p1", "p4", "p5", "p6", "p8", "p9"]);
  const mk = (id: string, updatedAt: string) => ({ ...pin("p3"), id, updatedAt });
  assert.deepEqual(sections([mk("a", "2026-12-01T10:00:00Z"), mk("b", "2026-12-01T12:00:00Z"), mk("c", "2026-12-01T11:00:00Z")]).status.map((p) => p.id), ["b", "c", "a"]);
});

test("lead-in before a colon near the start", () => {
  assert.deepEqual(leadIn("Port: free or fixed?"), ["Port:", "free or fixed?"]);
  assert.equal(leadIn("Ship the Claude Desktop bridge in v1, or leave it for later?"), null);
  assert.equal(leadIn("See http://x"), null);
  assert.equal(leadIn("A rather long opening that runs well past the limit for a lead: rest"), null);
});

test("ages", () => {
  const now = Date.parse("2026-12-01T20:00:00Z");
  assert.equal(ago("2026-12-01T19:59:40Z", now), "now");
  assert.equal(ago("2026-12-01T19:55:00Z", now), "5m");
  assert.equal(ago("2026-12-01T17:30:00Z", now), "2h");
  assert.equal(ago("2026-11-29T20:00:00Z", now), "2d");
  assert.equal(ago("nonsense", now), "nonsense");
});

test("picked options", () => {
  assert.deepEqual(picked(undefined), []);
  assert.deepEqual(picked({ choice: "a" }), ["a"]);
});

test("empty drafts", () => {
  assert.equal(draftEmpty(undefined), true);
  assert.equal(draftEmpty({ revision: 1, text: "  " }), true);
  assert.equal(draftEmpty({ revision: 1, choice: "a" }), false);
});

test("every pin in the fixture is a known kind with its fields", () => {
  for (const p of board.pins as Pin[]) {
    assert.ok(p.id && p.kind && p.summary && p.revision >= 1, p.id);
    assert.equal(unknownKind(p), null, p.id);
    // The core refuses a question without a source and keeps the source in the earlier wording.
    if (p.kind === "question") assert.ok(p.source?.agent && (!p.previous || p.previous.source?.agent), p.id);
  }
});

test("multiple choice: ticks in option order up to maxChoices, sent as choices", () => {
  const m = pin("p9");
  assert.equal(isMulti(m), true);
  assert.equal(isMulti(pin("p1")), false);
  assert.deepEqual(picked(m.draft), ["vet", "test"]);
  assert.deepEqual(togglePick(m, m.draft, "nix"), ["vet", "test", "nix"]);
  assert.deepEqual(togglePick(m, m.draft, "vet"), ["test"]);
  assert.equal(togglePick(m, { revision: 1, choices: ["vet", "test", "view"] }, "nix"), null);
  assert.deepEqual(togglePick(m, { revision: 1, choices: ["nix"] }, "vet"), ["vet", "nix"]);
  assert.equal(canSend(m, "answer", { revision: 1 }), "tick options or type an answer");
  assert.equal(canSend(m, "answer", m.draft), null);
  assert.equal(canSend(m, "answer", { revision: 1, choices: ["vet", "test", "view", "nix"] }), "at most 3 options");
  assert.equal(draftEmpty({ revision: 1, choices: ["vet"] }), false);
  assert.deepEqual(answerFrom(m, "answer", { revision: 1, choices: ["vet", "gone"], text: " and lint " }), { revision: 1, action: "answer", text: "and lint", choices: ["vet"] });
  assert.deepEqual(answerFrom(m, "dismiss", m.draft), { revision: 1, action: "dismiss" });
  // A single-choice pin ignores choices.
  assert.deepEqual(answerFrom(pin("p1"), "answer", { revision: 1, choices: ["files"] }), { revision: 1, action: "answer" });
  assert.equal(queuedLine(m, { revision: 1, action: "answer", choices: ["vet", "nix"], text: "ok" }), "Answer · go vet · nix flake check · ok");
  assert.equal(queuedLine(m, { revision: 1, action: "answer", choices: ["vet"] }, false), "Answer");
});

test("multiple choice: a tick changes the draft only, the check icon sends it", () => {
  const m = pin("p9");
  assert.deepEqual(tickDraft(m, undefined, "nix"), { revision: 1, choices: ["nix"] });
  assert.deepEqual(tickDraft(m, { revision: 1, choices: ["vet"], text: "and lint" }, "test"), { revision: 1, choices: ["vet", "test"], text: "and lint" });
  // Unticking everything leaves an empty draft.
  const empty = tickDraft(m, { revision: 1, choices: ["vet"] }, "vet");
  assert.deepEqual(empty, { revision: 1 });
  assert.equal(draftEmpty(empty), true);
  assert.equal(canSend(m, "answer", empty), "tick options or type an answer");
  assert.deepEqual(tickDraft(m, { revision: 1, choices: ["vet"], text: "lint" }, "vet"), { revision: 1, text: "lint" });
  assert.equal(tickDraft(m, { revision: 1, choices: ["vet", "test", "view"] }, "nix"), undefined);
  // The check icon sends the ticked set and the text.
  assert.deepEqual(answerFrom(m, "answer", tickDraft(m, { revision: 1, choices: ["vet"], text: "lint" }, "nix")), { revision: 1, action: "answer", text: "lint", choices: ["vet", "nix"] });
  // A queued pin shows its answer as the draft, so its set stays ticked.
  const queued = { ...m, draft: undefined, answer: { revision: 1, action: "answer" as const, choices: ["vet"], text: "ok" } };
  assert.deepEqual(shownDraft(queued), { revision: 1, choices: ["vet"], text: "ok" });
  assert.deepEqual(shownDraft(pin("p1")), pin("p1").draft);
  // A tick is an edit: the changed set takes the revision of the pin as shown, also on a queued pin reworded since.
  const reworded = { ...queued, revision: 3, answer: { ...queued.answer, revision: 2 } };
  assert.deepEqual(tickDraft(reworded, shownDraft(reworded), "test"), { revision: 3, choices: ["vet", "test"], text: "ok" });
});

test("badges show on decisions and questions only, with known values", () => {
  assert.equal(badgeOf({ ...pin("p1"), badge: "blocker" }), "blocker");
  assert.equal(badgeOf({ ...pin("p6"), badge: "later" }), "later");
  assert.equal(badgeOf({ ...pin("p3"), badge: "blocker" }), null);
  assert.equal(badgeOf({ ...pin("p1"), badge: "urgent" as never }), null);
  assert.equal(badgeOf(pin("p1")), null);
});
