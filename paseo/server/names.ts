import type { BoardSummary } from "../shared/contracts";
import { Backoff } from "./paseo-cli";

/** The fields of an agent snapshot the name mirror reads. */
export interface TitledAgent {
  readonly id: string;
  readonly title?: string | null;
  readonly archivedAt?: string | null;
}

/** The longest board name the core takes. */
export const BOARD_NAME_MAX = 60;

/** A session title as a board name: one line, at most BOARD_NAME_MAX characters, cut with an ellipsis. */
export function boardName(title: string | null | undefined): string {
  const line = (title ?? "").replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length <= BOARD_NAME_MAX ? line : `${chars.slice(0, BOARD_NAME_MAX - 1).join("").trimEnd()}…`;
}

export interface NameMirrorOptions {
  /** Names a board (`PUT /api/boards/{board}/name`). */
  writeName(board: string, name: string): Promise<void>;
  log?(message: string): void;
  /** When name writes go again after a failed one; default 5 s doubling up to 5 min. */
  backoff?: Backoff;
}

/**
 * Names each board after the session that owns it (contract section 9): the title of the owner, again whenever the
 * title or the owner changes. A board without an owner, or whose owner has no title yet, keeps its name. After a
 * failed write, name writes wait out an exponential backoff, with one log line per step.
 */
export class NameMirror {
  private boards: BoardSummary[] | null = null;
  private readonly titles = new Map<string, string>();
  /** Names the mirror wrote and hasn't seen come back yet, by board. */
  private readonly written = new Map<string, string>();
  private readonly log: (message: string) => void;
  private readonly backoff: Backoff;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: NameMirrorOptions) {
    this.log = options.log ?? (() => {});
    this.backoff = options.backoff ?? new Backoff();
  }

  /** Drops the pending retry of failed name writes. */
  stop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }

  /** The whole agent list (on start and after a reconnect). */
  replaceAgents(agents: Iterable<TitledAgent>): void {
    this.titles.clear();
    for (const agent of agents) this.observe(agent);
    this.reconcile();
  }

  upsertAgent(agent: TitledAgent): void {
    this.observe(agent);
    this.reconcile();
  }

  removeAgent(agentId: string): void {
    this.titles.delete(agentId);
  }

  setBoards(boards: BoardSummary[]): void {
    this.boards = boards;
    for (const b of boards) if (this.written.get(b.id) === (b.name ?? "")) this.written.delete(b.id);
    this.reconcile();
  }

  private observe(agent: TitledAgent): void {
    const name = agent.archivedAt ? "" : boardName(agent.title);
    if (name) this.titles.set(agent.id, name);
    else this.titles.delete(agent.id);
  }

  /** Writes the names again once the backoff after a failed write has passed. */
  private retryLater(delay: number): void {
    if (this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.reconcile();
    }, delay);
    this.retry.unref?.();
  }

  private reconcile(): void {
    if (!this.boards) return;
    const wait = this.backoff.wait();
    if (wait > 0) return this.retryLater(wait);
    for (const b of this.boards) {
      const want = b.owner ? this.titles.get(b.owner) : undefined;
      if (!want || (this.written.get(b.id) ?? b.name ?? "") === want) continue;
      this.written.set(b.id, want);
      this.options.writeName(b.id, want).then(
        () => this.backoff.succeed(),
        (error: unknown) => {
          if (this.written.get(b.id) === want) this.written.delete(b.id);
          // writes that fail together (one round of reconcile) count as one failure and log one line
          if (this.backoff.wait() > 0) return;
          const delay = this.backoff.fail();
          const message = error instanceof Error ? error.message : String(error);
          this.log(`naming board ${b.id}: ${message}; next name write in ${Math.round(delay / 1000)} s`);
          this.retryLater(delay);
        },
      );
    }
  }
}
