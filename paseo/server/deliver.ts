import type { BoardSummary } from "../shared/contracts";

/** What came of sending the queue of a board. */
export interface SendResult {
  ok: boolean;
  /** Answers sent. */
  count: number;
  message: string;
  /** The answers of a flush whose send failed and that the core didn't take back: to hand in at the next try. */
  unflush?: unknown[];
}

/**
 * How long a board has to be quiet after its last answer change before its queue goes out. Ticking several options of
 * a multi-select queues on every tick; the delay lets them go as one message, and leaves time to take one back.
 */
export const QUIET_MS = 3_000;
/** How long a board waits before another try after a send failed. */
const RETRY_MS = 30_000;
/**
 * How long an owner counts as busy after the bridge sent it the queue and before its status left idle. The send
 * starts a turn; until the agent list reports it, another send would hit a running agent.
 */
const SENT_GUARD_MS = 10_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Sends the queue of a board to its owner (contract sections 4 and 7): reads the owner, takes the queue out with
 * `POST /api/boards/{board}/flush` and sends the flush text as one message; the core saves large answers to files and
 * the text names each in one line with its path. When the send fails, the answers go back with
 * `POST /api/boards/{board}/unflush`. When that fails too, the result carries them as `unflush`, unless the core
 * turned them down with a 4xx, which another try would not change. Handed in again, they are put back and nothing
 * else happens: the board is not flushed until they are back, since a flush that takes something replaces what the
 * core keeps for the unflush, and not in the same call, so the quiet delay of the caller holds. A board without an
 * owner, or whose owner `ready` turns down (it started a turn in the meantime), is not flushed. Never throws: what
 * came of it is in the result.
 */
export async function deliverBoard(
  base: string,
  board: string,
  send: (agentId: string, text: string) => Promise<void>,
  ready: (agentId: string) => boolean = () => true,
  fetchImpl: typeof fetch = fetch,
  unflush?: unknown[],
): Promise<SendResult> {
  const path = (rest: string) => new URL(`api/boards/${encodeURIComponent(board)}${rest}`, base);
  const json = { "content-type": "application/json" };
  /** Puts answers back: how many the core restored, or why not, with the answers when another try is worth it. */
  const putBack = async (answers: unknown[]): Promise<{ restored: number } | { error: string; unflush?: unknown[] }> => {
    try {
      const res = await fetchImpl(path("/unflush"), { method: "POST", headers: json, body: JSON.stringify({ answers }) });
      // final: a board that is gone has no queue to put them in, and a body the core refuses stays refused
      if (res.status >= 400 && res.status < 500) return { error: `${res.status} ${await errorOf(res)}` };
      if (!res.ok) throw new Error(`${res.status} ${await errorOf(res)}`);
      const restored = ((await res.json()) as { restored?: unknown }).restored;
      return { restored: typeof restored === "number" ? restored : 0 };
    } catch (error) {
      return { error: message(error), unflush: answers };
    }
  };
  if (unflush) {
    const back = await putBack(unflush);
    if ("restored" in back) return { ok: true, count: 0, message: `${back.restored} answers are back in the queue` };
    const text = `Putting the answers of a failed send back failed: ${back.error}`;
    return { ok: false, count: 0, message: text, ...(back.unflush ? { unflush: back.unflush } : {}) };
  }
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
  if (!ready(owner)) return { ok: true, count: 0, message: "The owner is busy." };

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
  const count = answers.length;
  if (count === 0 || !text) return { ok: true, count: 0, message: "Nothing was queued." };

  try {
    await send(owner, text);
    return { ok: true, count, message: "" };
  } catch (error) {
    const back = await putBack(answers);
    const note = "restored" in back ? `${back.restored} answers are back in the queue` : `putting the answers back failed too: ${back.error}`;
    return {
      ok: false,
      count: 0,
      message: `Sending to the agent failed: ${message(error)}; ${note}`,
      ...("unflush" in back ? { unflush: back.unflush } : {}),
    };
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

/** The fields of an agent snapshot delivery reads. */
export interface StatusAgent {
  readonly id: string;
  readonly status?: string;
}

export interface DeliveryOptions {
  /**
   * Sends the queue of a board to its owner; `ready` tells whether the owner may get it now, `unflush` are the
   * answers the try before could not put back.
   */
  deliver(board: string, ready: (agentId: string) => boolean, unflush?: unknown[]): Promise<SendResult>;
  log?(message: string): void;
  retryMs?: number;
  sentGuardMs?: number;
  quietMs?: number;
  now?: () => number;
}

/**
 * Implicit Go (contract sections 4 and 7): a board with queued answers goes to its owner as soon as the
 * owner is idle and the board has been quiet for `QUIET_MS` since its last answer change (the newest answer in
 * `answeredAt`, or a change of the queued count, such as a take-back, seen here). While the owner runs, the answers stay in the core, where the user can take them back; whatever queued
 * up meanwhile goes as one message at the next idle. One send per board at a time. After a send the owner counts as
 * busy until the agent list shows it left idle (or 10 s passed), so a second answer can't reach it mid-turn. A
 * failed send is tried again after a pause or when the status of the owner changes. Answers a failed send could not
 * put back are tried again after the same pause, whatever the queue and the owner are by then; once they are back
 * the board is checked like any other, quiet delay included.
 */
export class Delivery {
  private boards: BoardSummary[] = [];
  private readonly status = new Map<string, string>();
  private readonly inFlight = new Set<string>();
  /** Owners sent to that the agent list hasn't shown leaving idle yet. */
  private readonly sent = new Map<string, ReturnType<typeof setTimeout>>();
  /** Boards whose last send failed, waiting for the retry. */
  private readonly failed = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per board: the answers of a failed send that are not back in the queue yet. */
  private readonly unflush = new Map<string, unknown[]>();
  /** Per board: the queue as last seen and when this bridge saw it change (0: as found). */
  private readonly seen = new Map<string, { key: string; changedAt: number }>();
  /** Boards waiting for their quiet delay to pass. */
  private readonly quiet = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;
  private readonly log: (message: string) => void;
  private readonly retryMs: number;
  private readonly sentGuardMs: number;
  private readonly quietMs: number;
  private readonly now: () => number;

  constructor(private readonly options: DeliveryOptions) {
    this.log = options.log ?? (() => {});
    this.retryMs = options.retryMs ?? RETRY_MS;
    this.sentGuardMs = options.sentGuardMs ?? SENT_GUARD_MS;
    this.quietMs = options.quietMs ?? QUIET_MS;
    this.now = options.now ?? Date.now;
  }

  setBoards(boards: BoardSummary[]): void {
    this.boards = boards;
    const ids = new Set<string>();
    for (const b of boards) {
      ids.add(b.id);
      const key = `${b.queued} ${b.answeredAt ?? ""}`;
      const prev = this.seen.get(b.id);
      if (!prev) this.seen.set(b.id, { key, changedAt: 0 });
      else if (prev.key !== key) this.seen.set(b.id, { key, changedAt: this.now() });
    }
    for (const id of [...this.seen.keys()]) if (!ids.has(id)) this.seen.delete(id);
    for (const id of [...this.unflush.keys()]) if (!ids.has(id)) this.unflush.delete(id);
    this.check();
  }

  replaceAgents(agents: Iterable<StatusAgent>): void {
    const before = new Map(this.status);
    this.status.clear();
    for (const agent of agents) if (agent.status) this.status.set(agent.id, agent.status);
    for (const [id, status] of this.status) if (before.get(id) !== status) this.statusChanged(id, status);
    this.check();
  }

  upsertAgent(agent: StatusAgent): void {
    if (!agent.status) return;
    const before = this.status.get(agent.id);
    this.status.set(agent.id, agent.status);
    if (before !== agent.status) this.statusChanged(agent.id, agent.status);
    this.check();
  }

  removeAgent(agentId: string): void {
    this.status.delete(agentId);
    this.clearSent(agentId);
  }

  stop(): void {
    this.stopped = true;
    for (const timer of [...this.sent.values(), ...this.failed.values(), ...this.quiet.values()]) clearTimeout(timer);
    this.sent.clear();
    this.failed.clear();
    this.quiet.clear();
  }

  /** Whether an owner may get its queue now: idle, and not just sent to. */
  ready = (agentId: string): boolean => this.status.get(agentId) === "idle" && !this.sent.has(agentId);

  private statusChanged(agentId: string, status: string): void {
    // the send took: the agent left idle
    if (status !== "idle") this.clearSent(agentId);
    // a new status is worth another try for a board whose send failed
    for (const b of this.boards) {
      if (b.owner !== agentId || this.unflush.has(b.id)) continue;
      const timer = this.failed.get(b.id);
      if (timer) clearTimeout(timer);
      this.failed.delete(b.id);
    }
  }

  private clearSent(agentId: string): void {
    const timer = this.sent.get(agentId);
    if (timer) clearTimeout(timer);
    this.sent.delete(agentId);
  }

  private check(): void {
    if (this.stopped) return;
    for (const b of this.boards) {
      if (this.inFlight.has(b.id) || this.failed.has(b.id)) continue;
      if (this.unflush.has(b.id)) {
        this.start(b.id, b.owner ?? "");
        continue;
      }
      if (!b.owner || b.queued === 0 || !this.ready(b.owner)) continue;
      const wait = this.quietUntil(b) - this.now();
      if (wait > 0) {
        this.waitQuiet(b.id, wait);
        continue;
      }
      this.start(b.id, b.owner);
    }
  }

  /** When the quiet delay of a board ends. */
  private quietUntil(b: BoardSummary): number {
    const answered = b.answeredAt ? Date.parse(b.answeredAt) : NaN;
    const changed = this.seen.get(b.id)?.changedAt ?? 0;
    return Math.max(Number.isNaN(answered) ? 0 : answered, changed) + this.quietMs;
  }

  private waitQuiet(board: string, ms: number): void {
    const timer = this.quiet.get(board);
    if (timer) clearTimeout(timer);
    this.quiet.set(
      board,
      setTimeout(() => {
        this.quiet.delete(board);
        this.check();
      }, ms),
    );
  }

  private start(board: string, owner: string): void {
    this.inFlight.add(board);
    const pending = this.unflush.get(board);
    this.options
      .deliver(board, this.ready, pending)
      .catch((error: unknown): SendResult => ({ ok: false, count: 0, message: message(error), unflush: this.unflush.get(board) }))
      .then((result) => {
        this.inFlight.delete(board);
        if (result.unflush) this.unflush.set(board, result.unflush);
        else this.unflush.delete(board);
        if (this.stopped) return;
        if (result.ok && result.count > 0) {
          this.log(`sent ${result.count} answers of ${board} to ${owner}`);
          this.clearSent(owner);
          this.sent.set(
            owner,
            setTimeout(() => {
              this.sent.delete(owner);
              this.check();
            }, this.sentGuardMs),
          );
        } else if (!result.ok) {
          this.log(`sending ${board} to ${owner} failed: ${result.message}`);
          this.failed.set(
            board,
            setTimeout(() => {
              this.failed.delete(board);
              this.check();
            }, this.retryMs),
          );
        }
        // no check after a flush: it changes the board, and the next list of boards brings the next check. A
        // put-back counts as a change of the queue, and one that restores nothing brings no list: check here.
        if (pending && result.ok) {
          const seen = this.seen.get(board);
          if (seen) seen.changedAt = this.now();
          this.check();
        }
      });
  }
}
