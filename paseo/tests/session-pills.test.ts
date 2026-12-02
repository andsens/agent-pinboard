import { describe, expect, it } from "vitest";
import { BoardPills, type PillTarget, pillText } from "../client/session-pills";
import type { BoardSummary } from "../shared/contracts";

function recorder() {
  const log: string[] = [];
  const pills = new BoardPills((target) => {
    log.push(`add ${target.agentId} ${target.board}${target.unseen ? " dot" : ""}`);
    return {
      update: (next: PillTarget) => log.push(`update ${next.agentId} ${next.board}${next.unseen ? " dot" : ""}`),
      remove: () => log.push(`remove ${target.agentId}`),
    };
  });
  return { pills, log };
}

const board = (id: string, owner: string | undefined, pins: number, queued = 0, unseen = 0): BoardSummary => ({
  id,
  ...(owner ? { owner } : {}),
  pins,
  queued,
  ...(unseen ? { unseen } : {}),
});

describe("pillText", () => {
  it("is just Pinboard, without counts", () => {
    expect(pillText({ board: "b-1", unseen: false })).toEqual({ label: "Pinboard", title: "Board b-1" });
    expect(pillText({ board: "b-1", unseen: true })).toEqual({ label: "Pinboard", title: "Board b-1, something new" });
  });
});

describe("BoardPills", () => {
  it("gives a pill to each owner of a board that sits in a workspace", () => {
    const { pills, log } = recorder();
    pills.replaceAgents([{ id: "a1", workspaceId: "w1" }, { id: "a2", workspaceId: null }, { id: "a3", workspaceId: "w1" }]);
    pills.setBoards([board("b-1", "a1", 3, 1), board("b-2", "a2", 1), board("b-3", undefined, 2), board("b-4", "zz", 1)]);
    expect(log).toEqual(["add a1 b-1"]);
    expect(pills.targets()).toEqual([{ agentId: "a1", workspaceId: "w1", board: "b-1", unseen: false }]);
  });

  it("shows the dot while the board has something unseen, and drops it once all is seen", () => {
    const { pills, log } = recorder();
    pills.replaceAgents([{ id: "a1", workspaceId: "w1" }]);
    pills.setBoards([board("b-1", "a1", 2, 0, 1)]);
    pills.setBoards([board("b-1", "a1", 3, 0, 2)]);
    pills.setBoards([board("b-1", "a1", 3, 1, 0)]);
    expect(log).toEqual(["add a1 b-1 dot", "update a1 b-1"]);
  });

  it("updates a pill in place when the board changes, and leaves it alone when only the counts do", () => {
    const { pills, log } = recorder();
    pills.replaceAgents([{ id: "a1", workspaceId: "w1" }]);
    pills.setBoards([board("b-1", "a1", 3)]);
    pills.setBoards([board("b-1", "a1", 3)]);
    pills.setBoards([board("b-1", "a1", 3, 2)]);
    pills.setBoards([board("b-5", "a1", 0)]);
    expect(log).toEqual(["add a1 b-1", "update a1 b-5"]);
  });

  it("moves the pill with a transfer, and registers it anew in another workspace", () => {
    const { pills, log } = recorder();
    pills.replaceAgents([{ id: "a1", workspaceId: "w1" }, { id: "a2", workspaceId: "w2" }]);
    pills.setBoards([board("b-1", "a1", 1)]);
    pills.setBoards([board("b-1", "a2", 1)]);
    pills.upsertAgent({ id: "a2", workspaceId: "w3" });
    expect(log).toEqual(["add a1 b-1", "remove a1", "add a2 b-1", "remove a2", "add a2 b-1"]);
  });

  it("drops the pill when the agent goes or is archived, and on clear", () => {
    const { pills, log } = recorder();
    pills.replaceAgents([{ id: "a1", workspaceId: "w1" }, { id: "a2", workspaceId: "w1" }, { id: "a3", workspaceId: "w1" }]);
    pills.setBoards([board("b-1", "a1", 1), board("b-2", "a2", 1), board("b-3", "a3", 1)]);
    pills.removeAgent("a1");
    pills.upsertAgent({ id: "a2", workspaceId: "w1", archivedAt: "2026-12-01T00:00:00Z" });
    pills.clear();
    expect(log.filter((l) => l.startsWith("remove"))).toEqual(["remove a1", "remove a2", "remove a3"]);
    expect(pills.targets()).toEqual([]);
  });
});
