import { BOARD_LABEL, type BoardSummary } from "../shared/contracts";
import { Backoff } from "./paseo-cli";

export interface LabelledAgent {
  readonly id: string;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly archivedAt?: string | null;
}

export function boardOfLabels(labels: Readonly<Record<string, string>> | null | undefined): string {
  return labels?.[BOARD_LABEL]?.trim() ?? "";
}

export interface LabelMirrorOptions {
  writeLabel(agentId: string, board: string): Promise<void>;
  transfer(board: string, agentId: string): Promise<void>;
  log?(message: string): void;
  backoff?: Backoff;
}

/** When the store refuses a transfer by label, the next reconcile sets the label back to what the store says. */
export class LabelMirror {
  private boards: BoardSummary[] | null = null;
  private loaded = false;
  private readonly seen = new Map<string, string>();
  /** Labels the plugin wrote and hasn't seen come back yet. */
  private readonly written = new Map<string, string>();
  private readonly transferring = new Set<string>();
  private readonly log: (message: string) => void;
  private readonly backoff: Backoff;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: LabelMirrorOptions) {
    this.log = options.log ?? (() => {});
    this.backoff = options.backoff ?? new Backoff();
  }

  stop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }

  replaceAgents(agents: Iterable<LabelledAgent>): void {
    const ids = new Set<string>();
    for (const agent of agents) {
      if (agent.archivedAt) continue;
      ids.add(agent.id);
      this.observe(agent);
    }
    for (const id of [...this.seen.keys()]) if (!ids.has(id)) this.removeAgent(id);
    this.loaded = true;
    this.reconcile();
  }

  upsertAgent(agent: LabelledAgent): void {
    if (agent.archivedAt) return this.removeAgent(agent.id);
    this.observe(agent);
    this.reconcile();
  }

  removeAgent(agentId: string): void {
    this.seen.delete(agentId);
    this.written.delete(agentId);
  }

  setBoards(boards: BoardSummary[]): void {
    this.boards = boards;
    this.reconcile();
  }

  private observe(agent: LabelledAgent): void {
    const value = boardOfLabels(agent.labels);
    const before = this.seen.get(agent.id);
    this.seen.set(agent.id, value);
    if (this.written.get(agent.id) === value) {
      this.written.delete(agent.id);
      return;
    }
    const byHand = this.loaded && value !== "" && value !== before;
    if (byHand) this.handOver(value, agent.id);
  }

  private handOver(board: string, agentId: string): void {
    const known = this.boards?.find((b) => b.id === board);
    if (!known) {
      this.log(`label ${BOARD_LABEL}=${board} on ${agentId} names no board; setting it back`);
      return;
    }
    if (known.owner === agentId) return;
    this.transferring.add(agentId);
    this.options
      .transfer(board, agentId)
      .then(
        () => {
          this.log(`board ${board} handed to ${agentId} (label set by hand)`);
          // Until the next board list shows the new owner, reconcile would set the label back.
          if (this.boards) {
            this.boards = this.boards.map((b) =>
              b.id === board ? { ...b, owner: agentId } : b.owner === agentId ? { ...b, owner: undefined } : b,
            );
          }
        },
        (error: unknown) =>
          this.log(`handing board ${board} to ${agentId}: ${error instanceof Error ? error.message : String(error)}`),
      )
      .finally(() => {
        this.transferring.delete(agentId);
        this.reconcile();
      });
  }

  private retryLater(delay: number): void {
    if (this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.reconcile();
    }, delay);
    this.retry.unref?.();
  }

  private reconcile(): void {
    if (!this.boards || !this.loaded) return;
    const wait = this.backoff.wait();
    if (wait > 0) return this.retryLater(wait);
    const owned = new Map<string, string>();
    for (const b of this.boards) if (b.owner) owned.set(b.owner, b.id);
    for (const [agentId, current] of this.seen) {
      if (this.transferring.has(agentId)) continue;
      const want = owned.get(agentId) ?? "";
      if ((this.written.get(agentId) ?? current) === want) continue;
      this.written.set(agentId, want);
      this.options.writeLabel(agentId, want).then(
        () => this.backoff.succeed(),
        (error: unknown) => {
          if (this.written.get(agentId) === want) this.written.delete(agentId);
          // The writes of one round that fail together count as one failure.
          if (this.backoff.wait() > 0) return;
          const delay = this.backoff.fail();
          const message = error instanceof Error ? error.message : String(error);
          this.log(`setting ${BOARD_LABEL} on ${agentId}: ${message}; next label write in ${Math.round(delay / 1000)} s`);
          this.retryLater(delay);
        },
      );
    }
  }
}

export function labelArgs(agentId: string, board: string): string[] {
  return ["agent", "update", agentId, "--label", `${BOARD_LABEL}=${board}`];
}
