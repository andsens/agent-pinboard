import { describe, expect, it, vi } from "vitest";
import { followBoards, parseBoards, waiting } from "../server/boards";
import { Delivery, QUIET_MS, type SendResult, deliverBoard } from "../server/deliver";
import type { BoardSummary } from "../shared/contracts";
import { SseParser } from "../server/sse";

const BASE = "http://127.0.0.1:4000/";
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fetch that answers by "METHOD path" and records each call. */
function fakeFetch(routes: Record<string, (body: string | undefined) => Response>) {
  const calls: string[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? "GET"} ${url.pathname}`;
    calls.push(key);
    const route = routes[key];
    if (!route) return json({ error: "no route" }, 404);
    return route(init?.body as string | undefined);
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const FLUSHED = { text: "Pinboard answers (2), board b-1:\n\n…", answers: [{ pin: "p1" }, { pin: "p2" }] };

describe("deliverBoard", () => {
  it("flushes and sends the text to the owner as one message", async () => {
    const { impl, calls } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
    });
    const send = vi.fn(async () => {});
    expect(await deliverBoard(BASE, "b-1", send, undefined, impl)).toEqual({ ok: true, count: 2, message: "" });
    expect(send).toHaveBeenCalledWith("a1", FLUSHED.text);
    expect(calls).toEqual(["GET /api/boards/b-1", "POST /api/boards/b-1/flush"]);
  });

  it("puts the answers back when the send fails", async () => {
    let unflushed: unknown;
    const { impl, calls } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
      "POST /api/boards/b-1/unflush": (body) => {
        unflushed = JSON.parse(body!);
        return json({ restored: 2 });
      },
    });
    const result = await deliverBoard(BASE, "b-1", async () => Promise.reject(new Error("agent a1 is closed")), undefined, impl);
    expect(result).toEqual({
      ok: false,
      count: 0,
      message: "Sending to the agent failed: agent a1 is closed; 2 answers are back in the queue",
    });
    expect(unflushed).toEqual({ answers: FLUSHED.answers });
    expect(calls.at(-1)).toBe("POST /api/boards/b-1/unflush");
  });

  it("sends the line of a large answer the core saved to a file, and hands it back with the file when the send fails", async () => {
    const saved = {
      text: 'Pinboard answers (1), board b-1:\n\np16 task "Run": done, 12.4 kB of output in /state/answers/b-1/p16-r1.txt\n',
      answers: [{ pin: "p16", action: "done", revision: 1, file: "/state/answers/b-1/p16-r1.txt", size: 12400, head: "Output:\n…" }],
    };
    let unflushed: unknown;
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(saved),
      "POST /api/boards/b-1/unflush": (body) => {
        unflushed = JSON.parse(body!);
        return json({ restored: 1 });
      },
    });
    const send = vi.fn(async () => {});
    expect(await deliverBoard(BASE, "b-1", send, undefined, impl)).toEqual({ ok: true, count: 1, message: "" });
    expect(send).toHaveBeenCalledWith("a1", saved.text);
    await deliverBoard(BASE, "b-1", async () => Promise.reject(new Error("closed")), undefined, impl);
    expect(unflushed).toEqual({ answers: saved.answers });
  });

  it("says so when putting them back fails too", async () => {
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
      "POST /api/boards/b-1/unflush": () => json({ error: "board gone" }, 404),
    });
    const result = await deliverBoard(BASE, "b-1", async () => Promise.reject(new Error("closed")), undefined, impl);
    expect(result.message).toBe("Sending to the agent failed: closed; putting the answers back failed too: 404 board gone");
    // a board that is gone has no queue to put them in
    expect(result.unflush).toBeUndefined();
  });

  it("hands back the answers it could not put back, and puts them back before anything else the next time", async () => {
    let status = 500;
    const { impl, calls } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
      "POST /api/boards/b-1/unflush": () => (status === 200 ? json({ restored: 2 }) : json({ error: "disk full" }, status)),
    });
    const failed = await deliverBoard(BASE, "b-1", async () => Promise.reject(new Error("closed")), undefined, impl);
    expect(failed.unflush).toEqual(FLUSHED.answers);
    // while they are not back, nothing is flushed: a flush would replace what the core kept for them
    calls.length = 0;
    const send = vi.fn(async () => {});
    expect(await deliverBoard(BASE, "b-1", send, undefined, impl, failed.unflush)).toEqual({
      ok: false,
      count: 0,
      message: "Putting the answers of a failed send back failed: 500 disk full",
      unflush: FLUSHED.answers,
    });
    expect(calls).toEqual(["POST /api/boards/b-1/unflush"]);
    // once they are back, the flush is left to the next check, which waits for the board to be quiet
    status = 200;
    calls.length = 0;
    expect(await deliverBoard(BASE, "b-1", send, undefined, impl, failed.unflush)).toEqual({
      ok: true,
      count: 0,
      message: "2 answers are back in the queue",
    });
    expect(calls).toEqual(["POST /api/boards/b-1/unflush"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("gives up on answers the core turns down with a 4xx", async () => {
    const { impl, calls } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
      "POST /api/boards/b-1/unflush": () => json({ error: "answers: required" }, 400),
    });
    const failed = await deliverBoard(BASE, "b-1", async () => Promise.reject(new Error("closed")), undefined, impl);
    expect(failed.message).toBe("Sending to the agent failed: closed; putting the answers back failed too: 400 answers: required");
    expect(failed.unflush).toBeUndefined();
    // the same for answers handed in from an earlier try
    calls.length = 0;
    const again = await deliverBoard(BASE, "b-1", async () => {}, undefined, impl, FLUSHED.answers);
    expect(again).toEqual({ ok: false, count: 0, message: "Putting the answers of a failed send back failed: 400 answers: required" });
    expect(again.unflush).toBeUndefined();
    expect(calls).toEqual(["POST /api/boards/b-1/unflush"]);
  });

  it("sends nothing when nothing was queued", async () => {
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json({ text: "", answers: [] }),
    });
    const send = vi.fn(async () => {});
    expect(await deliverBoard(BASE, "b-1", send, undefined, impl)).toEqual({ ok: true, count: 0, message: "Nothing was queued." });
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't flush a board without an owner, or one that isn't there", async () => {
    const { impl, calls } = fakeFetch({ "GET /api/boards/b-1": () => json({ id: "b-1" }) });
    expect(await deliverBoard(BASE, "b-1", async () => {}, undefined, impl)).toEqual({
      ok: false,
      count: 0,
      message: "The board has no owner to send the answers to.",
    });
    expect(calls).toEqual(["GET /api/boards/b-1"]);
    expect((await deliverBoard(BASE, "b-9", async () => {}, undefined, impl)).message).toBe("there is no board b-9");
  });

  it("doesn't flush when the owner turned busy", async () => {
    const { impl, calls } = fakeFetch({ "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }) });
    const send = vi.fn(async () => {});
    expect(await deliverBoard(BASE, "b-1", send, (agent) => agent !== "a1", impl)).toEqual({
      ok: true,
      count: 0,
      message: "The owner is busy.",
    });
    expect(calls).toEqual(["GET /api/boards/b-1"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("reports a failed flush", async () => {
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json({ error: "disk full" }, 500),
    });
    expect((await deliverBoard(BASE, "b-1", async () => {}, undefined, impl)).message).toBe("flush: 500 disk full");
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
    const answers = [{ pin: "p1" }];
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
        if (calls.length === 1) return { ok: false, count: 0, message: "closed", unflush: [{ pin: "p1" }] };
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
    expect(calls).toEqual([undefined, [{ pin: "p1" }]]);
    // the unflush changes the board: the queue goes 3 seconds after that
    delivery.setBoards([b(2, 29_000)]);
    await settle(2_900);
    expect(calls).toHaveLength(2);
    await settle(200);
    expect(calls).toEqual([undefined, [{ pin: "p1" }], undefined]);
    delivery.stop();
    vi.useRealTimers();
  });

  it("checks the board itself after a retried unflush that put nothing back", async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: (unknown[] | undefined)[] = [];
    const delivery = new Delivery({
      deliver: async (_board, _ready, unflush) => {
        calls.push(unflush);
        if (calls.length === 1) return { ok: false, count: 0, message: "closed", unflush: [{ pin: "p1" }] };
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
    expect(calls).toEqual([undefined, [{ pin: "p1" }]]);
    await settle(2_900);
    expect(calls).toHaveLength(2);
    await settle(200);
    expect(calls).toEqual([undefined, [{ pin: "p1" }], undefined]);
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

describe("boards", () => {
  it("reads the board list and counts the pins waiting", () => {
    expect(
      parseBoards({
        boards: [
          { id: "b-1", owner: "a1", name: "x", pins: 3, queued: 1, unseen: 2, updatedAt: "…" },
          { id: "b-2", owner: "", pins: 0, queued: 0, unseen: 0 },
          { owner: "a3" },
          null,
        ],
      }),
    ).toEqual([
      { id: "b-1", owner: "a1", name: "x", pins: 3, queued: 1, unseen: 2 },
      { id: "b-2", pins: 0, queued: 0 },
    ]);
    expect(parseBoards({})).toEqual([]);
    expect(waiting({ pins: 3, queued: 1 })).toBe(2);
  });

  it("parses server-sent events split anywhere", () => {
    const got: string[] = [];
    const parser = new SseParser((event, data) => got.push(`${event}:${data}`));
    parser.push('event: board\ndata: {"id":');
    parser.push('"b-1"}\n\n: comment\n\nevent: boards\r\ndata: \r\n\r\ndata: plain\n\n');
    expect(got).toEqual(['board:{"id":"b-1"}', "boards:", "message:plain"]);
  });

  it("follows the list: once on connect, again after a burst of events, not when it didn't change", async () => {
    let lists = [
      { boards: [{ id: "b-1", owner: "a1", pins: 1, queued: 0 }] },
      { boards: [{ id: "b-1", owner: "a1", pins: 1, queued: 0 }] },
      { boards: [{ id: "b-1", owner: "a1", pins: 2, queued: 1 }] },
    ];
    let push!: (text: string) => void;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (text) => controller.enqueue(new TextEncoder().encode(text));
      },
    });
    const { impl, calls } = fakeFetch({
      "GET /api/boards": () => json(lists.shift()),
      "GET /api/events": () => new Response(stream as never, { status: 200 }),
    });
    const seen: unknown[] = [];
    const changed: (string | null)[] = [];
    const stop = followBoards(BASE, (boards) => seen.push(boards), () => {}, impl, 10, (id) => changed.push(id));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(changed).toEqual([null]);
    push('event: board\ndata: {"id":"b-1"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(seen).toHaveLength(1);
    push('event: board\ndata: {"id":"b-1"}\n\nevent: boards\ndata: \n\nevent: reload\ndata: \n\n');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toEqual([{ id: "b-1", owner: "a1", pins: 2, queued: 1 }]);
    expect(calls.filter((c) => c === "GET /api/boards")).toHaveLength(3);
    // each changed board by ID, and null when any may have changed
    expect(changed).toEqual([null, "b-1", "b-1", null]);
    stop();
    lists = [];
  });
});
