import { describe, expect, it, vi } from "vitest";
import { BOARD_NAME_MAX, NameMirror, boardName } from "../server/names";
import { Backoff } from "../server/paseo-cli";
import type { BoardSummary } from "../shared/contracts";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const board = (id: string, owner?: string, name?: string): BoardSummary => ({
  id,
  ...(owner ? { owner } : {}),
  ...(name ? { name } : {}),
  pins: 1,
  queued: 0,
});

function setup(write: (board: string, name: string) => Promise<void> = async () => {}) {
  const writes: [string, string][] = [];
  const log = vi.fn();
  const mirror = new NameMirror({
    writeName: async (b, n) => {
      writes.push([b, n]);
      await write(b, n);
    },
    log,
    backoff: new Backoff(1000, 1000),
  });
  return { mirror, writes, log };
}

describe("boardName", () => {
  it("makes one line of a title and cuts a long one with an ellipsis", () => {
    expect(boardName("  Fix the\nstatus  panel ")).toBe("Fix the status panel");
    expect(boardName(null)).toBe("");
    const long = boardName("x".repeat(100));
    expect([...long]).toHaveLength(BOARD_NAME_MAX);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("NameMirror", () => {
  it("names a board after the title of its owner, once", () => {
    const { mirror, writes } = setup();
    mirror.replaceAgents([{ id: "a1", title: "The session" }, { id: "a2", title: null }]);
    expect(writes).toEqual([]);
    mirror.setBoards([board("b-1", "a1"), board("b-2", "a2", "kept"), board("b-3")]);
    expect(writes).toEqual([["b-1", "The session"]]);
    mirror.setBoards([board("b-1", "a1"), board("b-2", "a2", "kept"), board("b-3")]);
    expect(writes).toHaveLength(1);
    mirror.setBoards([board("b-1", "a1", "The session")]);
    expect(writes).toHaveLength(1);
  });

  it("renames on a new title and on a new owner", () => {
    const { mirror, writes } = setup();
    mirror.replaceAgents([{ id: "a1", title: "First" }, { id: "a2", title: "Second session" }]);
    mirror.setBoards([board("b-1", "a1", "First")]);
    mirror.upsertAgent({ id: "a1", title: "First, renamed" });
    expect(writes).toEqual([["b-1", "First, renamed"]]);
    mirror.setBoards([board("b-1", "a2", "First, renamed")]);
    expect(writes).toEqual([
      ["b-1", "First, renamed"],
      ["b-1", "Second session"],
    ]);
  });

  it("backs off after a failed write and tries again", async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const { mirror, writes, log } = setup(async () => {
        if (fail) throw new Error("503");
      });
      mirror.replaceAgents([{ id: "a1", title: "T" }]);
      mirror.setBoards([board("b-1", "a1")]);
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("naming board b-1: 503"));
      fail = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toEqual([
        ["b-1", "T"],
        ["b-1", "T"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
