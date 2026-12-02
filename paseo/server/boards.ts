import type { BoardSummary } from "../shared/contracts";
import { SseParser } from "./sse";

/** How long a burst of board events is gathered into one fetch of the list. */
const SETTLE_MS = 100;

/** The boards of a `GET /api/boards` answer (contract section 7), the malformed ones left out. */
export function parseBoards(body: unknown): BoardSummary[] {
  const list = (body as { boards?: unknown } | null)?.boards;
  if (!Array.isArray(list)) return [];
  const out: BoardSummary[] = [];
  for (const raw of list) {
    const b = raw as Record<string, unknown> | null;
    if (!b || typeof b.id !== "string") continue;
    const owner = typeof b.owner === "string" && b.owner.trim() ? b.owner.trim() : undefined;
    const name = typeof b.name === "string" && b.name ? b.name : undefined;
    const answeredAt = typeof b.answeredAt === "string" && b.answeredAt ? b.answeredAt : undefined;
    const unseen = typeof b.unseen === "number" && b.unseen > 0 ? b.unseen : 0;
    out.push({
      id: b.id,
      ...(owner ? { owner } : {}),
      ...(name ? { name } : {}),
      pins: typeof b.pins === "number" ? b.pins : 0,
      queued: typeof b.queued === "number" ? b.queued : 0,
      ...(unseen ? { unseen } : {}),
      ...(answeredAt ? { answeredAt } : {}),
    });
  }
  return out;
}

/** The board ID of the data of an `event: board`, or null when it names none. */
function boardIdOf(data: string): string | null {
  try {
    const id = (JSON.parse(data) as { id?: unknown } | null)?.id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** Pins waiting on the user: pins without a queued answer. */
export function waiting(board: Pick<BoardSummary, "pins" | "queued">): number {
  return Math.max(0, board.pins - board.queued);
}

/**
 * Follows the boards of a core: the list on every (re)connect and again after each `event: board` or `event: boards`,
 * a burst gathered into one fetch. Reconnects after a lost stream, waiting longer each time up to a minute. Returns
 * the stop function. `onBoard` hears the ID of each `event: board`, and null on every (re)connect and `event: boards`,
 * when any board may have changed.
 */
export function followBoards(
  base: string,
  onBoards: (boards: BoardSummary[]) => void,
  log: (message: string) => void = () => {},
  fetchImpl: typeof fetch = fetch,
  settleMs = SETTLE_MS,
  onBoard: (id: string | null) => void = () => {},
): () => void {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = "";

  const fetchList = async () => {
    const res = await fetchImpl(new URL("api/boards", base), { signal: stop.signal });
    if (!res.ok) throw new Error(`GET api/boards: ${res.status}`);
    const boards = parseBoards(await res.json());
    const key = JSON.stringify(boards);
    if (key === last) return;
    last = key;
    onBoards(boards);
  };
  const refetch = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      if (stop.signal.aborted) return;
      fetchList().catch((error) => {
        if (!stop.signal.aborted) log(`fetching boards: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, settleMs);
  };

  (async () => {
    let wait = 1_000;
    while (!stop.signal.aborted) {
      try {
        const events = await fetchImpl(new URL("api/events", base), { signal: stop.signal });
        if (!events.ok || !events.body) throw new Error(`GET api/events: ${events.status}`);
        // the list after the stream is open, so no change falls between the two
        await fetchList();
        onBoard(null);
        wait = 1_000;
        const parser = new SseParser((event, data) => {
          if (event === "board" || event === "boards") refetch();
          if (event === "boards") onBoard(null);
          if (event === "board") onBoard(boardIdOf(data));
        });
        const decoder = new TextDecoder();
        for await (const chunk of events.body as unknown as AsyncIterable<Uint8Array>) {
          parser.push(decoder.decode(chunk, { stream: true }));
        }
        if (!stop.signal.aborted) log("the event stream of the core ended; reconnecting");
      } catch (error) {
        if (stop.signal.aborted) return;
        log(`following boards: ${error instanceof Error ? error.message : String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait = Math.min(wait * 2, 60_000);
    }
  })();
  return () => {
    stop.abort();
    if (timer) clearTimeout(timer);
  };
}
