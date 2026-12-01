// The core HTTP API of docs/contracts.md, section 7. Paths are relative so the view works under any prefix.
import type { Answer, Board, BoardSummary, Draft } from "./types";

const b = (board: string) => `api/boards/${encodeURIComponent(board)}`;
const p = (board: string, pin: string) => `${b(board)}/pins/${encodeURIComponent(pin)}`;

async function call(method: string, url: string, body?: unknown): Promise<Response> {
  const res = await fetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).trim();
    let msg = text;
    try {
      msg = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      // Not JSON: the text as it came.
    }
    throw new Error(`${method} ${url}: ${res.status}${msg ? ` ${msg.slice(0, 200)}` : ""}`);
  }
  return res;
}

export async function listBoards(): Promise<BoardSummary[]> {
  const body = (await (await call("GET", "api/boards")).json()) as { boards?: BoardSummary[] };
  return Array.isArray(body.boards) ? body.boards : [];
}

/** The board, or null when the core doesn't know it. */
export async function getBoard(board: string): Promise<Board | null> {
  const res = await fetch(b(board));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${b(board)}: ${res.status}`);
  return (await res.json()) as Board;
}

export const deleteBoard = (board: string) => call("DELETE", b(board));
export const putDraft = (board: string, pin: string, d: Draft) => call("PUT", `${p(board, pin)}/draft`, d);
export const deleteDraft = (board: string, pin: string) => call("DELETE", `${p(board, pin)}/draft`);
export const putAnswer = (board: string, pin: string, a: Answer) => call("PUT", `${p(board, pin)}/answer`, a);
export const deleteAnswer = (board: string, pin: string) => call("DELETE", `${p(board, pin)}/answer`);
export const seen = (board: string, pin: string) => call("POST", `${p(board, pin)}/seen`);
export const attachmentURL = (board: string, pin: string, n: number) =>
  `${b(board)}/attachments/${encodeURIComponent(pin)}/${n}`;
