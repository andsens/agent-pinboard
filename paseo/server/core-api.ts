import type { Answer, Board, Draft } from "../shared/board/types";

/**
 * The calls of the core HTTP API (contract section 6) that the native board makes through the plugin server: read a
 * board, write a draft or an answer, take an answer back, report a pin seen, fetch an image attachment.
 */

const boardPath = (board: string) => `api/boards/${encodeURIComponent(board)}`;
const pinPath = (board: string, pin: string) => `${boardPath(board)}/pins/${encodeURIComponent(pin)}`;

/** A request to the core; a status other than 2xx throws with the error the core gave. */
export async function coreCall(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const res = await fetchImpl(new URL(path, base), {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).trim();
    let message = text;
    try {
      const error = (JSON.parse(text) as { error?: unknown }).error;
      if (typeof error === "string") message = error;
    } catch {
      // not JSON: the text as it came
    }
    throw new Error(`${method} ${path}: ${res.status}${message ? ` ${message.slice(0, 200)}` : ""}`);
  }
  return res;
}

/** Whether a value has the shape of Board JSON, as far as the native board relies on it. */
export function isBoard(value: unknown): value is Board {
  const b = value as Partial<Board> | null;
  return (
    !!b &&
    typeof b === "object" &&
    typeof b.id === "string" &&
    Array.isArray(b.pins) &&
    b.pins.every((p) => !!p && typeof p.id === "string" && typeof p.kind === "string" && typeof p.summary === "string")
  );
}

/** The board, or null when the core doesn't know it. */
export async function getBoard(base: string, board: string, fetchImpl: typeof fetch = fetch): Promise<Board | null> {
  const res = await fetchImpl(new URL(boardPath(board), base));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${boardPath(board)}: ${res.status}`);
  const body: unknown = await res.json();
  if (!isBoard(body)) throw new Error(`GET ${boardPath(board)}: not a board`);
  return body;
}

/** Stores the draft of a pin; null drops it. */
export async function putDraft(base: string, board: string, pin: string, draft: Draft | null, fetchImpl: typeof fetch = fetch) {
  await coreCall(base, draft ? "PUT" : "DELETE", `${pinPath(board, pin)}/draft`, draft ?? undefined, fetchImpl);
}

/** Queues an answer, replacing a queued one; null takes the queued answer back, which makes it the draft again. */
export async function putAnswer(base: string, board: string, pin: string, answer: Answer | null, fetchImpl: typeof fetch = fetch) {
  await coreCall(base, answer ? "PUT" : "DELETE", `${pinPath(board, pin)}/answer`, answer ?? undefined, fetchImpl);
}

/** Clears `changed` and `unseen` of a pin. */
export async function markSeen(base: string, board: string, pin: string, fetchImpl: typeof fetch = fetch) {
  await coreCall(base, "POST", `${pinPath(board, pin)}/seen`, undefined, fetchImpl);
}

/** An image attachment as its content type and the bytes in base64, for a `data:` URL on the client. */
export async function getAttachment(
  base: string,
  board: string,
  pin: string,
  n: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ type: string; data: string }> {
  const path = `${boardPath(board)}/attachments/${encodeURIComponent(pin)}/${n}`;
  const res = await coreCall(base, "GET", path, undefined, fetchImpl);
  const type = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim();
  return { type, data: Buffer.from(await res.arrayBuffer()).toString("base64") };
}
