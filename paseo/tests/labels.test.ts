import { describe, expect, it, vi } from "vitest";
import { LabelMirror, boardOfLabels, labelArgs } from "../server/labels";
import { Backoff } from "../server/paseo-cli";
import type { BoardSummary } from "../shared/contracts";

const L = "pinboard.board";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const board = (id: string, owner?: string): BoardSummary => ({ id, ...(owner ? { owner } : {}), pins: 1, queued: 0 });

function setup(transfer: (board: string, agent: string) => Promise<void> = async () => {}) {
  const writes: [string, string][] = [];
  const log = vi.fn();
  const mirror = new LabelMirror({
    writeLabel: async (agentId, value) => {
      writes.push([agentId, value]);
    },
    transfer: vi.fn(transfer),
    log,
  });
  return { mirror, writes, log, transfer: mirror["options"].transfer as ReturnType<typeof vi.fn> };
}

describe("boardOfLabels", () => {
  it("reads the label, blank as none", () => {
    expect(boardOfLabels({ [L]: " b-1 " })).toBe("b-1");
    expect(boardOfLabels({ [L]: "" })).toBe("");
    expect(boardOfLabels({})).toBe("");
    expect(boardOfLabels(undefined)).toBe("");
  });
  it("builds the paseo CLI call", () => {
    expect(labelArgs("a1", "b-1")).toEqual(["agent", "update", "a1", "--label", `${L}=b-1`]);
    expect(labelArgs("a1", "")).toEqual(["agent", "update", "a1", "--label", `${L}=`]);
  });
});

describe("LabelMirror", () => {
  it("waits for both the agents and the boards, then sets the owner label and empties stale ones", () => {
    const { mirror, writes } = setup();
    mirror.setBoards([board("b-1", "a1"), board("b-2")]);
    expect(writes).toEqual([]);
    mirror.replaceAgents([
      { id: "a1" },
      { id: "a2", labels: { [L]: "b-2" } },
      { id: "a3", labels: { [L]: "b-9" } },
      { id: "a4", labels: { other: "x" } },
      { id: "a5", labels: { [L]: "b-1" }, archivedAt: "2026-12-01T00:00:00Z" },
    ]);
    // the start doesn't take labels as transfers: the store wins
    expect(writes).toEqual([
      ["a1", "b-1"],
      ["a2", ""],
      ["a3", ""],
    ]);
  });

  it("writes a label once, and takes its echo as no change", () => {
    const { mirror, writes, transfer } = setup();
    mirror.replaceAgents([{ id: "a1" }]);
    mirror.setBoards([board("b-1", "a1")]);
    mirror.setBoards([board("b-1", "a1")]);
    mirror.upsertAgent({ id: "a1", labels: { other: "y" } });
    expect(writes).toEqual([["a1", "b-1"]]);
    mirror.upsertAgent({ id: "a1", labels: { [L]: "b-1" } });
    expect(transfer).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });

  it("moves the label on a claim in the store", () => {
    const { mirror, writes } = setup();
    mirror.replaceAgents([{ id: "a1", labels: { [L]: "b-1" } }, { id: "a2" }]);
    mirror.setBoards([board("b-1", "a1")]);
    expect(writes).toEqual([]);
    mirror.setBoards([board("b-1", "a2")]);
    expect(writes).toEqual([
      ["a1", ""],
      ["a2", "b-1"],
    ]);
  });

  it("passes a label set by hand on as a transfer", async () => {
    const { mirror, writes, transfer, log } = setup();
    mirror.replaceAgents([{ id: "a1", labels: { [L]: "b-1" } }, { id: "a2" }]);
    mirror.setBoards([board("b-1", "a1")]);
    mirror.upsertAgent({ id: "a2", labels: { [L]: "b-1" } });
    expect(transfer).toHaveBeenCalledWith("b-1", "a2");
    await flush();
    // the old owner loses the label before the next board list comes; the new one keeps it
    expect(writes).toEqual([["a1", ""]]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("handed to a2"));
    mirror.setBoards([board("b-1", "a2")]);
    expect(writes).toEqual([["a1", ""]]);
  });

  it("takes a new agent created with the label as a transfer", async () => {
    const { mirror, transfer } = setup();
    mirror.replaceAgents([{ id: "a1", labels: { [L]: "b-1" } }]);
    mirror.setBoards([board("b-1", "a1")]);
    mirror.upsertAgent({ id: "a9", labels: { [L]: "b-1" } });
    expect(transfer).toHaveBeenCalledWith("b-1", "a9");
  });

  it("sets the label back when the store refuses the transfer", async () => {
    const { mirror, writes, log } = setup(async () => {
      throw new Error("409 agent a2 owns board b-2 with pins");
    });
    mirror.replaceAgents([{ id: "a1", labels: { [L]: "b-1" } }, { id: "a2", labels: { [L]: "b-2" } }]);
    mirror.setBoards([board("b-1", "a1"), board("b-2", "a2")]);
    mirror.upsertAgent({ id: "a2", labels: { [L]: "b-1" } });
    expect(writes).toEqual([]);
    await flush();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("409"));
    expect(writes).toEqual([["a2", "b-2"]]);
  });

  it("sets back a label naming a board the store doesn't have", () => {
    const { mirror, writes, transfer } = setup();
    mirror.replaceAgents([{ id: "a1" }]);
    mirror.setBoards([]);
    mirror.upsertAgent({ id: "a1", labels: { [L]: "b-x" } });
    expect(transfer).not.toHaveBeenCalled();
    expect(writes).toEqual([["a1", ""]]);
  });

  it("backs off after failed writes, with one log line per step, and resets on success", async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const writes: string[] = [];
      const log = vi.fn();
      const mirror = new LabelMirror({
        writeLabel: async (agentId, value) => {
          writes.push(`${agentId}=${value}`);
          if (fail) throw new Error("spawn paseo ENOENT");
        },
        transfer: async () => {},
        log,
        backoff: new Backoff(1_000, 4_000),
      });
      mirror.replaceAgents([{ id: "a1" }, { id: "a2" }]);
      mirror.setBoards([board("b-1", "a1"), board("b-2", "a2")]);
      await vi.advanceTimersByTimeAsync(0);
      // two writes failed together: one step, one line
      expect(writes).toEqual(["a1=b-1", "a2=b-2"]);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toMatch(/spawn paseo ENOENT; next label write in 1 s/);

      // changes during the backoff write nothing
      mirror.upsertAgent({ id: "a1", labels: { other: "x" } });
      mirror.setBoards([board("b-1", "a1"), board("b-2", "a2")]);
      expect(writes).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(writes).toHaveLength(4);
      expect(log.mock.calls[1]![0]).toMatch(/next label write in 2 s/);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(log.mock.calls[2]![0]).toMatch(/next label write in 4 s/);
      await vi.advanceTimersByTimeAsync(4_000);
      // capped
      expect(log.mock.calls[3]![0]).toMatch(/next label write in 4 s/);
      expect(log).toHaveBeenCalledTimes(4);

      fail = false;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(writes.slice(-2)).toEqual(["a1=b-1", "a2=b-2"]);
      expect(log).toHaveBeenCalledTimes(4);
      // the next failure starts from the first step again
      fail = true;
      mirror.setBoards([board("b-1", "a2"), board("b-2")]);
      await vi.advanceTimersByTimeAsync(0);
      expect(log.mock.calls[4]![0]).toMatch(/next label write in 1 s/);
      mirror.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets removed and archived agents", () => {
    const { mirror, writes } = setup();
    mirror.replaceAgents([{ id: "a1" }, { id: "a2" }]);
    mirror.removeAgent("a1");
    mirror.upsertAgent({ id: "a2", archivedAt: "2026-12-01T00:00:00Z" });
    mirror.setBoards([board("b-1", "a1"), board("b-2", "a2")]);
    expect(writes).toEqual([]);
  });
});
