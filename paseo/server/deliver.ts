import type { AnswerOut, Store } from "./board/src/index";
import { BoardError } from "./board/src/index";
import type { BoardSummary } from "../shared/contracts";

export type Flushed = Pick<AnswerOut, "pin" | "revision" | "file">[];

export interface SendResult {
  ok: boolean;
  count: number;
  message: string;
  /** Answers a failed send could not put back, to hand in at the next try. */
  unflush?: Flushed;
}

export const QUIET_MS = 3_000;
const RETRY_MS = 30_000;
/** The send starts a turn, but the agent list reports the owner busy only some time later. */
const SENT_GUARD_MS = 10_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Given `unflush`, only puts those answers back: a flush would replace what the store keeps for the unflush, and
 * returning first lets the quiet delay of the caller hold again. Never throws.
 */
export async function deliverBoard(
  store: Store,
  board: string,
  send: (agentId: string, text: string) => Promise<void>,
  ready: (agentId: string) => boolean = () => true,
  unflush?: Flushed,
): Promise<SendResult> {
  const putBack = async (answers: Flushed): Promise<{ restored: number } | { error: string; unflush?: Flushed }> => {
    try {
      return { restored: await store.unflush(board, answers) };
    } catch (error) {
      // A busy board (409) or a failing storage is worth another try; any other refusal of the store is final.
      const final = error instanceof BoardError && error.status !== 409;
      return { error: message(error), ...(final ? {} : { unflush: answers }) };
    }
  };
  if (unflush) {
    const back = await putBack(unflush);
    if ("restored" in back) return { ok: true, count: 0, message: `${back.restored} answers are back in the queue` };
    const text = `Putting the answers of a failed send back failed: ${back.error}`;
    return { ok: false, count: 0, message: text, ...(back.unflush ? { unflush: back.unflush } : {}) };
  }
  let owner: string;
  try {
    owner = (await store.get(board)).owner?.trim() ?? "";
  } catch (error) {
    return { ok: false, count: 0, message: message(error) };
  }
  if (!owner) return { ok: false, count: 0, message: "The board has no owner to send the answers to." };
  if (!ready(owner)) return { ok: true, count: 0, message: "The owner is busy." };

  let text: string;
  let answers: Flushed;
  try {
    ({ text, answers } = await store.flush(board));
  } catch (error) {
    return { ok: false, count: 0, message: `flush: ${message(error)}` };
  }
  const count = answers.length;
  if (count === 0 || !text) return { ok: true, count: 0, message: "Nothing was queued." };

  try {
    await send(owner, text);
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
  try {
    await store.delivered(board);
    return { ok: true, count, message: "" };
  } catch (error) {
    return { ok: true, count, message: `confirming the delivery failed: ${message(error)}` };
  }
}

export interface StatusAgent {
  readonly id: string;
  readonly status?: string;
}

export interface DeliveryOptions {
  deliver(board: string, ready: (agentId: string) => boolean, unflush?: Flushed): Promise<SendResult>;
  log?(message: string): void;
  retryMs?: number;
  sentGuardMs?: number;
  quietMs?: number;
  now?: () => number;
}

/**
 * The quiet delay runs from the newest `answeredAt` or from a change of the queued count this plugin saw, since a
 * take-back leaves no time on the board. Answers a failed send could not put back are tried again after the retry
 * pause whatever the queue and the owner are by then; a status change of the owner does not hurry them.
 */
export class Delivery {
  private boards: BoardSummary[] = [];
  private readonly status = new Map<string, string>();
  private readonly inFlight = new Set<string>();
  /** Owners sent to that the agent list hasn't shown leaving idle yet. */
  private readonly sent = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failed = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unflush = new Map<string, Flushed>();
  /** `changedAt` 0: unchanged since this plugin first saw the board. */
  private readonly seen = new Map<string, { key: string; changedAt: number }>();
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
    // answers still to put back stay, also for a board no longer listed: they go back to the board they left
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

  ready = (agentId: string): boolean => this.status.get(agentId) === "idle" && !this.sent.has(agentId);

  private statusChanged(agentId: string, status: string): void {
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
    for (const id of this.unflush.keys()) {
      if (this.inFlight.has(id) || this.failed.has(id)) continue;
      this.start(id, this.boards.find((b) => b.id === id)?.owner ?? "");
    }
    for (const b of this.boards) {
      if (this.inFlight.has(b.id) || this.failed.has(b.id) || this.unflush.has(b.id)) continue;
      if (!b.owner || b.queued === 0 || !this.ready(b.owner)) continue;
      const wait = this.quietUntil(b) - this.now();
      if (wait > 0) {
        this.waitQuiet(b.id, wait);
        continue;
      }
      this.start(b.id, b.owner);
    }
  }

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
        // A flush changes the board, and the next board list brings the next check. A put-back that restores
        // nothing brings no list, so it checks here.
        if (pending && result.ok) {
          const seen = this.seen.get(board);
          if (seen) seen.changedAt = this.now();
          this.check();
        }
      });
  }
}
