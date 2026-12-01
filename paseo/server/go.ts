import type { GoResult } from "../shared/contracts";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Go (contract sections 4 and 9): takes the queue of a board out with `POST /api/boards/{board}/flush` and sends the
 * flush text to the owner as one message. When the send fails, the answers go back with
 * `POST /api/boards/{board}/unflush`. A board without an owner is not flushed. Never throws: what came of it is in
 * the result, for the `go-result` message.
 */
export async function goBoard(
  base: string,
  board: string,
  send: (agentId: string, text: string) => Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<GoResult> {
  const path = (rest: string) => new URL(`api/boards/${encodeURIComponent(board)}${rest}`, base);
  const json = { "content-type": "application/json" };
  let owner: string | undefined;
  try {
    const res = await fetchImpl(path(""));
    if (!res.ok) throw new Error(res.status === 404 ? `there is no board ${board}` : `GET board: ${res.status}`);
    const value = ((await res.json()) as { owner?: unknown }).owner;
    owner = typeof value === "string" && value.trim() ? value.trim() : undefined;
  } catch (error) {
    return { ok: false, count: 0, message: message(error) };
  }
  if (!owner) return { ok: false, count: 0, message: "The board has no owner to send the answers to." };

  let text: string;
  let answers: unknown[];
  try {
    const res = await fetchImpl(path("/flush"), { method: "POST", headers: json, body: "{}" });
    if (!res.ok) throw new Error(`flush: ${res.status} ${await errorOf(res)}`);
    const body = (await res.json()) as { text?: unknown; answers?: unknown };
    text = typeof body.text === "string" ? body.text : "";
    answers = Array.isArray(body.answers) ? body.answers : [];
  } catch (error) {
    return { ok: false, count: 0, message: message(error) };
  }
  if (answers.length === 0 || !text) return { ok: true, count: 0, message: "Nothing was queued." };

  try {
    await send(owner, text);
    return { ok: true, count: answers.length, message: "" };
  } catch (error) {
    let back = "";
    try {
      const res = await fetchImpl(path("/unflush"), { method: "POST", headers: json, body: JSON.stringify({ answers }) });
      if (!res.ok) throw new Error(`${res.status} ${await errorOf(res)}`);
      const restored = ((await res.json()) as { restored?: unknown }).restored;
      back = `; ${typeof restored === "number" ? restored : 0} answers are back in the queue`;
    } catch (unflush) {
      back = `; putting the answers back failed too: ${message(unflush)}`;
    }
    return { ok: false, count: 0, message: `Sending to the agent failed: ${message(error)}${back}` };
  }
}

async function errorOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body.error === "string" ? body.error : "";
  } catch {
    return "";
  }
}
