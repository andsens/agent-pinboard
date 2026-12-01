import { describe, expect, it, vi } from "vitest";
import { followBoards, parseBoards, waiting } from "../server/boards";
import { goBoard } from "../server/go";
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

describe("goBoard", () => {
  it("flushes and sends the text to the owner as one message", async () => {
    const { impl, calls } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
    });
    const send = vi.fn(async () => {});
    expect(await goBoard(BASE, "b-1", send, impl)).toEqual({ ok: true, count: 2, message: "" });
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
    const result = await goBoard(BASE, "b-1", async () => Promise.reject(new Error("agent a1 is closed")), impl);
    expect(result).toEqual({
      ok: false,
      count: 0,
      message: "Sending to the agent failed: agent a1 is closed; 2 answers are back in the queue",
    });
    expect(unflushed).toEqual({ answers: FLUSHED.answers });
    expect(calls.at(-1)).toBe("POST /api/boards/b-1/unflush");
  });

  it("says so when putting them back fails too", async () => {
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json(FLUSHED),
      "POST /api/boards/b-1/unflush": () => json({ error: "board gone" }, 404),
    });
    const result = await goBoard(BASE, "b-1", async () => Promise.reject(new Error("closed")), impl);
    expect(result.message).toBe("Sending to the agent failed: closed; putting the answers back failed too: 404 board gone");
  });

  it("sends nothing when nothing was queued", async () => {
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json({ text: "", answers: [] }),
    });
    const send = vi.fn(async () => {});
    expect(await goBoard(BASE, "b-1", send, impl)).toEqual({ ok: true, count: 0, message: "Nothing was queued." });
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't flush a board without an owner, or one that isn't there", async () => {
    const { impl, calls } = fakeFetch({ "GET /api/boards/b-1": () => json({ id: "b-1" }) });
    expect(await goBoard(BASE, "b-1", async () => {}, impl)).toEqual({
      ok: false,
      count: 0,
      message: "The board has no owner to send the answers to.",
    });
    expect(calls).toEqual(["GET /api/boards/b-1"]);
    expect((await goBoard(BASE, "b-9", async () => {}, impl)).message).toBe("there is no board b-9");
  });

  it("reports a failed flush", async () => {
    const { impl } = fakeFetch({
      "GET /api/boards/b-1": () => json({ id: "b-1", owner: "a1" }),
      "POST /api/boards/b-1/flush": () => json({ error: "disk full" }, 500),
    });
    expect((await goBoard(BASE, "b-1", async () => {}, impl)).message).toBe("flush: 500 disk full");
  });
});

describe("boards", () => {
  it("reads the board list and counts the pins waiting", () => {
    expect(
      parseBoards({
        boards: [
          { id: "b-1", owner: "a1", name: "x", pins: 3, queued: 1, updatedAt: "…" },
          { id: "b-2", owner: "", pins: 0, queued: 0 },
          { owner: "a3" },
          null,
        ],
      }),
    ).toEqual([
      { id: "b-1", owner: "a1", name: "x", pins: 3, queued: 1 },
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
    const stop = followBoards(BASE, (boards) => seen.push(boards), () => {}, impl, 10);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    push('event: board\ndata: {"id":"b-1"}\n\n');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(seen).toHaveLength(1);
    push('event: board\ndata: {"id":"b-1"}\n\nevent: boards\ndata: \n\nevent: reload\ndata: \n\n');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toEqual([{ id: "b-1", owner: "a1", pins: 2, queued: 1 }]);
    expect(calls.filter((c) => c === "GET /api/boards")).toHaveLength(3);
    stop();
    lists = [];
  });
});
