import { expect, test } from "vitest";
import { checksum, frame, unframe } from "../src/index";

const board = JSON.stringify({ id: "b-abc123", pins: [{ id: "p1", summary: "Größe ✓ 😀" }] }, null, 2) + "\n";

test("a framed text comes back whole", () => {
  for (const text of [board, "", "x", "#pinboard 1 0000000000000000\n", "line\n#pinboard\n"]) {
    expect(unframe(frame(text)), JSON.stringify(text)).toEqual({ verdict: "whole", text });
  }
});

test("a framed text cut at any length is torn", () => {
  const framed = frame(board);
  for (let n = 0; n < framed.length; n++) {
    expect(unframe(framed.slice(0, n)).verdict, `cut at ${n}`).toBe("torn");
  }
  // and so is one with something after it
  expect(unframe(framed + "x").verdict).toBe("torn");
});

test("the start of one framed text and the end of another are torn", () => {
  const one = frame(board);
  const longer = frame(board.replace("p1", "p2") + " ".repeat(40));
  const same = frame(board.replace("p1", "p2"));
  for (const two of [longer, same]) {
    for (let n = 1; n < Math.max(one.length, two.length); n++) {
      // a writer that got as far as n over the file of another
      for (const mixed of [one.slice(0, n) + two.slice(n), two.slice(0, n) + one.slice(n)]) {
        if (mixed === one || mixed === two) continue;
        expect(unframe(mixed).verdict, `mixed at ${n}`).toBe("torn");
      }
    }
  }
});

test("an empty file is torn", () => {
  expect(unframe("")).toEqual({ verdict: "torn" });
});

test("JSON without a header is a file from before", () => {
  expect(unframe(board)).toEqual({ verdict: "legacy", text: board });
  // a part of one is no JSON
  for (let n = 1; n < board.length - 1; n++) expect(unframe(board.slice(0, n)).verdict, `cut at ${n}`).toBe("torn");
  expect(unframe("not a board").verdict).toBe("torn");
});

test("the checksum tells texts apart and is the same every time", () => {
  expect(checksum(board)).toMatch(/^[0-9a-f]{16}$/);
  expect(checksum(board)).toBe(checksum(board));
  expect(checksum(board)).not.toBe(checksum(board.replace("p1", "p2")));
  expect(checksum("ab")).not.toBe(checksum("ba"));
});
