import { BOARD_LABEL, type BoardSummary } from "../shared/contracts";
import { Backoff } from "./paseo-cli";

/** The fields of an agent snapshot the mirror reads. */
export interface LabelledAgent {
  readonly id: string;
  readonly labels?: Readonly<Record<string, string>> | null;
  readonly archivedAt?: string | null;
}

/** The board an agent label names, or "" for none (missing or blank). */
export function boardOfLabels(labels: Readonly<Record<string, string>> | null | undefined): string {
  return labels?.[BOARD_LABEL]?.trim() ?? "";
}

export interface LabelMirrorOptions {
  /** Sets the board label of an agent; "" takes it off (an empty value). */
  writeLabel(agentId: string, board: string): Promise<void>;
  /** Hands a board to an agent (`PUT /api/boards/{board}/owner`). */
  transfer(board: string, agentId: string): Promise<void>;
  log?(message: string): void;
  /** When label writes go again after a failed one; default 5 s doubling up to 5 min. */
  backoff?: Backoff;
}

/**
 * Mirrors board ownership onto the agent label `agent-pinboard.board` (contract sections 3 and 9). The core holds
 * ownership; the label follows it: set on the owner, emptied on an agent that owns no board. A label changed by hand
 * (a new value the bridge didn't write) is a transfer: the board goes to that agent, and when the core refuses, the
 * label is set back to what the core says. Labels found when the bridge starts are not taken as transfers: there the
 * core wins. After a failed write, label writes wait out an exponential backoff, with one log line per step.
 */
export class LabelMirror {
  private boards: BoardSummary[] | null = null;
  private loaded = false;
  /** The label of each agent as last seen. */
  private readonly seen = new Map<string, string>();
  /** Labels the bridge wrote and hasn't seen come back yet. */
  private readonly written = new Map<string, string>();
  /** Agents a transfer is on its way to. */
  private readonly transferring = new Set<string>();
  private readonly log: (message: string) => void;
  private readonly backoff: Backoff;
  private retry: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: LabelMirrorOptions) {
    this.log = options.log ?? (() => {});
    this.backoff = options.backoff ?? new Backoff();
  }

  /** Drops the pending retry of failed label writes. */
  stop(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
  }

  /** The whole agent list (on start and after a reconnect). */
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
    // A new value nobody here wrote, on an agent seen before or one created after the start: set by hand.
    const byHand = this.loaded && value !== "" && value !== before;
    if (byHand) this.handOver(value, agent.id);
  }

  private handOver(board: string, agentId: string): void {
    const known = this.boards?.find((b) => b.id === board);
    if (!known) {
      this.log(`label ${BOARD_LABEL}=${board} on ${agentId} names no board of the core; setting it back`);
      return;
    }
    if (known.owner === agentId) return;
    this.transferring.add(agentId);
    this.options
      .transfer(board, agentId)
      .then(
        () => {
          this.log(`board ${board} handed to ${agentId} (label set by hand)`);
          // the core's event brings the new owner; until then the mirror keeps what it knew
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

  /** Brings the labels in line again once the backoff after a failed write has passed. */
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
          // writes that fail together (one round of reconcile) count as one failure and log one line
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

/** The arguments of the paseo CLI that set the board label of an agent; "" leaves an empty label. */
export function labelArgs(agentId: string, board: string): string[] {
  return ["agent", "update", agentId, "--label", `${BOARD_LABEL}=${board}`];
}
