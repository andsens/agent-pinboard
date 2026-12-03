import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BoardList, summaryOf } from "../server/boards";
import { Delivery, QUIET_MS, type SendResult, deliverBoard } from "../server/deliver";
import type { Store } from "../server/board/src/index";
import type { BoardSummary } from "../shared/contracts";
import { queued, tempStore } from "./store-helpers";

/** The store with `unflush` failing as a storage would. */
const failingUnflush = (store: Store, error: () => Error) =>
  new Proxy(store, {
    get: (target, key) => (key === "unflush" ? async () => Promise.reject(error()) : Reflect.get(target, key, target)),
  });

describe("deliverBoard", () => {
  it("flushes and sends the text to the owner as one message", async () => {
    const { store } = await tempStore();
    const { board } = await queued(store);
    const send = vi.fn(async () => {});
    expect(await deliverBoard(store, board, send)).toEqual({ ok: true, count: 1, message: "" });
    expect(send).toHaveBeenCalledWith("a1", expect.stringContaining("Files."));
    expect((await store.list())[0]!.queued).toBe(0);
  });

  it("puts the answers back when the send fails", async () => {
    const { store } = await tempStore();
    const { board, pin } = await queued(store);
    const result = await deliverBoard(store, board, async () => Promise.reject(new Error("agent a1 is closed")));
    expect(result).toEqual({
      ok: false,
      count: 0,
      message: "Sending to the agent failed: agent a1 is closed; 1 answers are back in the queue",
    });
    const back = await store.get(board);
    expect(back.pins.find((p) => p.id === pin)?.answer?.text).toBe("Files.");
  });

  it("sends the line of a large answer the store saved to a file, and removes the file when the send fails", async () => {
    const { store, dir } = await tempStore();
    const { board } = await queued(store, "a1", "x".repeat(3_000));
    const send = vi.fn(async (_agent: string, _text: string) => Promise.reject(new Error("closed")));
    await deliverBoard(store, board, send);
    expect(send.mock.calls[0]![1]).toContain(join(dir, "answers", board) + sep);
    expect(send.mock.calls[0]![1]).not.toContain("x".repeat(3_000));
    expect((await store.list())[0]!.queued).toBe(1);
    const ok = vi.fn(async () => {});
    expect(await deliverBoard(store, board, ok)).toEqual({ ok: true, count: 1, message: "" });
  });

  it("gives up on answers the store refuses, and keeps those a failing storage could not put back", async () => {
    const { store } = await tempStore();
    const { board } = await queued(store);
    const closed = async () => Promise.reject(new Error("closed"));
    const failed = await deliverBoard(failingUnflush(store, () => new Error("disk full")), board, closed);
    expect(failed.message).toBe("Sending to the agent failed: closed; putting the answers back failed too: disk full");
    expect(failed.unflush).toHaveLength(1);
    // while they are not back, nothing is flushed: a flush would replace what the store kept for them
    const send = vi.fn(async () => {});
    expect(await deliverBoard(failingUnflush(store, () => new Error("disk full")), board, send, undefined, failed.unflush)).toEqual({
      ok: false,
      count: 0,
      message: "Putting the answers of a failed send back failed: disk full",
      unflush: failed.unflush,
    });
    // once they are back, the flush is left to the next check, which waits for the board to be quiet
    expect(await deliverBoard(store, board, send, undefined, failed.unflush)).toEqual({
      ok: true,
      count: 0,
      message: "1 answers are back in the queue",
    });
    expect(send).not.toHaveBeenCalled();
    expect((await store.list())[0]!.queued).toBe(1);
    // a board that is gone has no queue to put them in
    await store.delete(board);
    const gone = await deliverBoard(store, board, send, undefined, failed.unflush);
    expect(gone.ok).toBe(false);
    expect(gone.unflush).toBeUndefined();
  });

  it("sends nothing when nothing was queued", async () => {
    const { store } = await tempStore();
    const { board } = await store.addPin("a1", "status", { summary: "Tests run" });
    const send = vi.fn(async () => {});
    expect(await deliverBoard(store, board, send)).toEqual({ ok: true, count: 0, message: "Nothing was queued." });
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't flush a board without an owner, or one that isn't there", async () => {
    const { store } = await tempStore();
    const { board } = await queued(store);
    await store.setOwner(board, null);
    expect(await deliverBoard(store, board, async () => {})).toEqual({
      ok: false,
      count: 0,
      message: "The board has no owner to send the answers to.",
    });
    expect((await deliverBoard(store, "b-9", async () => {})).ok).toBe(false);
  });

  it("doesn't flush when the owner turned busy", async () => {
    const { store } = await tempStore();
    const { board } = await queued(store);
    const send = vi.fn(async () => {});
    expect(await deliverBoard(store, board, send, (agent) => agent !== "a1")).toEqual({
      ok: true,
      count: 0,
      message: "The owner is busy.",
    });
    expect(send).not.toHaveBeenCalled();
    expect((await store.list())[0]!.queued).toBe(1);
  });
});

describe("Delivery", () => {
  const T0 = Date.parse("2026-12-01T20:00:00Z");
  const at = (ms: number) => new Date(T0 + ms).toISOString();
  const b = (queued: number, answeredMs?: number, owner = "a1"): BoardSummary => ({
    id: "b-1",
    owner,
    pins: 3,
    queued,
    ...(answeredMs !== undefined ? { answeredAt: at(answeredMs) } : {}),
  });

  function setup(result: SendResult = { ok: true, count: 1, message: "" }) {
    vi.useFakeTimers({ now: T0 });
    const sends: string[] = [];
    const delivery = new Delivery({
      deliver: async (board, ready) => {
        if (!ready("a1")) return { ok: true, count: 0, message: "busy" };
        sends.push(board);
        return result;
      },
      retryMs: 30_000,
      sentGuardMs: 60_000,
    });
    return { delivery, sends };
  }
  const settle = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
  };

  it("waits three seconds of quiet, then sends what queued as one message", async () => {
    expect(QUIET_MS).toBe(3_000);
    const { delivery, sends } = setup();
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, 0)]);
    await settle(2_000);
    // a second tick of a multi-select restarts the delay
    delivery.setBoards([b(1, 2_000)]);
    await settle(2_900);
    expect(sends).toEqual([]);
    await settle(200);
    expect(sends).toEqual(["b-1"]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("holds the queue while the owner runs and sends it at the next idle", async () => {
    const { delivery, sends } = setup();
    delivery.replaceAgents([{ id: "a1", status: "running" }]);
    delivery.setBoards([b(2, 0)]);
    await settle(10_000);
    expect(sends).toEqual([]);
    delivery.upsertAgent({ id: "a1", status: "idle" });
    await settle();
    expect(sends).toEqual(["b-1"]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("restarts the delay on a take-back, and sends nothing once the queue is empty", async () => {
    const { delivery, sends } = setup();
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(2, 0)]);
    await settle(2_500);
    delivery.setBoards([b(1, 0)]);
    await settle(2_000);
    expect(sends).toEqual([]);
    delivery.setBoards([b(0)]);
    await settle(10_000);
    expect(sends).toEqual([]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("sends once, then waits for the owner to leave idle before the next send", async () => {
    const { delivery, sends } = setup();
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, -5_000)]);
    await settle();
    expect(sends).toEqual(["b-1"]);
    // a new answer before the agent list shows the turn
    delivery.setBoards([b(1, 1_000)]);
    await settle(5_000);
    expect(sends).toEqual(["b-1"]);
    delivery.upsertAgent({ id: "a1", status: "running" });
    delivery.upsertAgent({ id: "a1", status: "idle" });
    await settle();
    expect(sends).toEqual(["b-1", "b-1"]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("tries a failed send again after a pause", async () => {
    const { delivery, sends } = setup({ ok: false, count: 0, message: "closed" });
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, -5_000)]);
    await settle();
    delivery.setBoards([b(1, -5_000)]);
    await settle(29_000);
    expect(sends).toEqual(["b-1"]);
    await settle(1_000);
    expect(sends).toEqual(["b-1", "b-1"]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("tries a failed unflush again, with nothing queued and an owner that is not idle", async () => {
    vi.useFakeTimers({ now: T0 });
    const answers = [{ pin: "p1", revision: 1 }];
    const calls: (unknown[] | undefined)[] = [];
    const delivery = new Delivery({
      deliver: async (_board, _ready, unflush) => {
        calls.push(unflush);
        return calls.length < 3
          ? { ok: false, count: 0, message: "closed", unflush: answers }
          : { ok: true, count: 0, message: "The owner is busy." };
      },
      retryMs: 30_000,
    });
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, -5_000)]);
    await settle();
    // the flush emptied the queue, and the owner closed
    delivery.upsertAgent({ id: "a1", status: "closed" });
    delivery.setBoards([b(0)]);
    await settle(29_000);
    expect(calls).toEqual([undefined]);
    await settle(1_000);
    expect(calls).toEqual([undefined, answers]);
    await settle(30_000);
    expect(calls).toEqual([undefined, answers, answers]);
    // back in the queue: the board waits for its owner like any other
    delivery.setBoards([b(1, 0)]);
    await settle(60_000);
    expect(calls).toHaveLength(3);
    delivery.stop();
    vi.useRealTimers();
  });

  it("waits for the board to be quiet after a retried unflush put the answers back", async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: (unknown[] | undefined)[] = [];
    const delivery = new Delivery({
      deliver: async (_board, _ready, unflush) => {
        calls.push(unflush);
        if (calls.length === 1) return { ok: false, count: 0, message: "closed", unflush: [{ pin: "p1", revision: 1 }] };
        return unflush ? { ok: true, count: 0, message: "1 answers are back in the queue" } : { ok: true, count: 1, message: "" };
      },
      retryMs: 30_000,
    });
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, -5_000)]);
    await settle();
    delivery.setBoards([b(0)]);
    // an answer queued a second before the retry
    await settle(29_000);
    delivery.setBoards([b(1, 29_000)]);
    await settle(1_000);
    expect(calls).toEqual([undefined, [{ pin: "p1", revision: 1 }]]);
    // the unflush changes the board: the queue goes 3 seconds after that
    delivery.setBoards([b(2, 29_000)]);
    await settle(2_900);
    expect(calls).toHaveLength(2);
    await settle(200);
    expect(calls).toEqual([undefined, [{ pin: "p1", revision: 1 }], undefined]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("puts answers back for a board that left the list, such as one of the directory before a switch", async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: (unknown[] | undefined)[] = [];
    const delivery = new Delivery({
      deliver: async (_board, _ready, unflush) => {
        calls.push(unflush);
        if (calls.length === 1) return { ok: false, count: 0, message: "closed", unflush: [{ pin: "p1", revision: 1 }] };
        return { ok: true, count: 0, message: "1 answers are back in the queue" };
      },
      retryMs: 30_000,
    });
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, -5_000)]);
    await settle();
    delivery.setBoards([]);
    await settle(30_000);
    expect(calls).toEqual([undefined, [{ pin: "p1", revision: 1 }]]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("checks the board itself after a retried unflush that put nothing back", async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: (unknown[] | undefined)[] = [];
    const delivery = new Delivery({
      deliver: async (_board, _ready, unflush) => {
        calls.push(unflush);
        if (calls.length === 1) return { ok: false, count: 0, message: "closed", unflush: [{ pin: "p1", revision: 1 }] };
        return unflush ? { ok: true, count: 0, message: "0 answers are back in the queue" } : { ok: true, count: 1, message: "" };
      },
      retryMs: 30_000,
    });
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([b(1, -5_000)]);
    await settle();
    // a newer answer of the same pin: the unflush restores nothing and the core sends no event
    delivery.setBoards([b(1, 10_000)]);
    await settle(30_000);
    expect(calls).toEqual([undefined, [{ pin: "p1", revision: 1 }]]);
    await settle(2_900);
    expect(calls).toHaveLength(2);
    await settle(200);
    expect(calls).toEqual([undefined, [{ pin: "p1", revision: 1 }], undefined]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("leaves boards without an owner, or with an owner it doesn't know, alone", async () => {
    const { delivery, sends } = setup();
    delivery.replaceAgents([{ id: "a1", status: "idle" }]);
    delivery.setBoards([{ id: "b-2", pins: 1, queued: 1, answeredAt: at(-9_000) }, b(1, -9_000, "zz")]);
    await settle(10_000);
    expect(sends).toEqual([]);
    delivery.stop();
    vi.useRealTimers();
  });
});

describe("BoardList", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("reads the list whole at first and after a change to the list, else only the boards that changed", async () => {
    const { store } = await tempStore();
    const { board } = await store.addPin("a1", "status", { summary: "One" });
    const seen: BoardSummary[][] = [];
    const source = { list: vi.fn(() => store.list()), get: vi.fn((id: string) => store.get(id)) };
    const boards = new BoardList(source, (b) => seen.push(b), () => {}, 10);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toEqual([{ id: board, owner: "a1", pins: 1, queued: 0 }]);
    // a change that left the list as it was passes nothing on
    boards.changed(board, false);
    await sleep(40);
    expect(seen).toHaveLength(1);
    // a burst of changes to one board: one read of that board
    const { pin } = await store.addPin("a1", "decision", { summary: "Two?" });
    await store.putDraft(board, pin, { text: "typ" });
    boards.changed(board, false);
    boards.changed(board, false);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toEqual([{ id: board, owner: "a1", pins: 2, queued: 0, unseen: 1 }]);
    expect(source.list).toHaveBeenCalledTimes(1);
    expect(source.get).toHaveBeenCalledTimes(2);
    // a new board shows in the list: read whole
    const { board: other } = await store.addPin("a2", "status", { summary: "Other" });
    boards.changed(other, true);
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(source.list).toHaveBeenCalledTimes(2);
    expect(seen[2]!.map((b) => b.id).sort()).toEqual([board, other].sort());
    // a board that went is found by reading the list again
    await store.delete(other);
    boards.changed(other, false);
    await vi.waitFor(() => expect(seen).toHaveLength(4));
    expect(seen[3]!.map((b) => b.id)).toEqual([board]);
    boards.stop();
  });

  it("counts a board as the list of the store does", async () => {
    const { store } = await tempStore();
    const { board, pin } = await store.addPin("a1", "decision", { summary: "Q?" });
    await store.addPin("a1", "status", { summary: "S" });
    await store.putAnswer(board, pin, { action: "answer", text: "A." });
    await store.setName(board, "Named");
    expect(summaryOf(await store.get(board))).toEqual((await store.list())[0]);
  });
});
