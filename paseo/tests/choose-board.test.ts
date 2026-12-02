import { describe, expect, it } from "vitest";
import { chooseBoard } from "../client/choose-board";
import type { BoardSummary } from "../shared/contracts";

const boards: BoardSummary[] = [
  { id: "b-1", owner: "a1", pins: 2, queued: 0 },
  { id: "b-2", pins: 1, queued: 0 },
  { id: "b-3", owner: "a3", pins: 0, queued: 0 },
];

describe("chooseBoard", () => {
  it("picks the board the agent owns, and follows a change of agent", () => {
    expect(chooseBoard("a1", boards)).toEqual({ kind: "board", board: "b-1" });
    expect(chooseBoard("a3", boards)).toEqual({ kind: "board", board: "b-3" });
  });

  it("says why there is no board: no agent in focus, or an agent without one", () => {
    expect(chooseBoard(null, boards)).toEqual({ kind: "no-agent" });
    expect(chooseBoard("a2", boards)).toEqual({ kind: "no-board" });
    expect(chooseBoard("a1", [])).toEqual({ kind: "no-board" });
  });
});
