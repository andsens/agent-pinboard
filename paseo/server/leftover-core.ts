// The update path from 0.3.0, where the plugin started a Go core on the state directory. Such a core may still run
// after the update, and it writes the boards back from memory, so the store must not open beside it. Remove this
// file once no 0.3.0 install is left to update.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** How long one request to the core may take. */
const ASK_MS = 2_000;
/** How long the core gets to answer at all, and to exit after it took the exit. */
const STOP_MS = 10_000;
const POLL_MS = 100;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function ask(url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown> | null } | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ASK_MS);
  try {
    const res = await fetch(url, { ...init, signal: abort.signal });
    const body: unknown = await res.json().catch(() => null);
    return { status: res.status, body: body && typeof body === "object" ? (body as Record<string, unknown>) : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether a process runs; one of another user counts. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Stops the core that `core.json` in the state directory names. The process decides: while its pid runs, the core is
 * there, answering or not, since it still answers requests and writes for a moment after it stops listening. A core
 * whose health carries the ID of the file is asked to exit (`POST /api/exit` with that ID), then waited for until its
 * pid is gone. A pid whose health answers with another ID is another program. Gives a line for the log when it
 * stopped one, null when there was none, and throws while one may still write, or when `core.json` can't be read.
 * `core.json`, `core.log` and `lock` stay.
 */
export async function stopLeftoverCore(state: string, stopMs = STOP_MS): Promise<string | null> {
  const path = join(state, "core.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`can't read ${path}, which names the core of an earlier version that may still run: ${(error as Error).message}`);
  }
  let file: { url?: unknown; id?: unknown; pid?: unknown; version?: unknown };
  try {
    file = (JSON.parse(text) ?? {}) as typeof file;
  } catch {
    return null;
  }
  const { url, id, pid } = file;
  if (typeof url !== "string" || typeof id !== "string" || id === "" || typeof pid !== "number") return null;
  if (!alive(pid)) return null;
  const base = url.replace(/\/$/, "");
  const what = `the Pinboard core ${typeof file.version === "string" ? `${file.version} ` : ""}at ${base} (pid ${pid})`;
  const until = Date.now() + stopMs;
  const still = (how: string) =>
    new Error(
      `${what} still runs on ${state} and ${how}. The boards stay closed until it is gone: stop it (pinboard stop ` +
        "--state with that directory, or end the process), then open the board again.",
    );

  for (;;) {
    const health = await ask(`${base}/api/health`);
    if (health) {
      if (health.status !== 200 || health.body?.id !== id) return null;
      break;
    }
    if (!alive(pid)) return null;
    if (Date.now() >= until) throw still("does not answer");
    await sleep(POLL_MS);
  }
  await ask(`${base}/api/exit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
  const stopped = Date.now() + stopMs;
  while (alive(pid)) {
    if (Date.now() >= stopped) throw still("did not stop when asked");
    await sleep(POLL_MS);
  }
  return `stopped ${what}, left from an earlier version on ${state}`;
}
