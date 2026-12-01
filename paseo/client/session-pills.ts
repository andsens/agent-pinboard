import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { BoardSummary } from "../shared/contracts";

/** The fields of an agent snapshot that decide its pill. */
export interface AgentLike {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly archivedAt?: string | null;
}

/** What a pill shows and where it sits. */
export interface PillTarget {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly board: string;
  /** Pins without a queued answer. */
  readonly waiting: number;
  readonly queued: number;
}

/** The label and title of a pill. */
export function pillText(target: Pick<PillTarget, "board" | "waiting" | "queued">): { label: string; title: string } {
  const label = target.queued ? `Pinboard ${target.waiting} · ${target.queued} queued` : `Pinboard ${target.waiting}`;
  const pins = `${target.waiting} ${target.waiting === 1 ? "pin waits" : "pins wait"} on you`;
  const queued = target.queued ? `, ${target.queued} ${target.queued === 1 ? "answer" : "answers"} queued for Go` : "";
  return { label, title: `Board ${target.board}: ${pins}${queued}` };
}

export interface Pill {
  update(target: PillTarget): void;
  remove(): void;
}

/**
 * One composer pill per agent that owns a board (contract section 9), kept in step with the agent list (for the
 * workspace) and the boards of the core (for the owner and the counts). `add` registers the pill of a target; a change
 * of counts or board updates it in place, a move to another workspace registers it anew.
 */
export class BoardPills {
  private readonly agents = new Map<string, string | null>();
  private boards: BoardSummary[] = [];
  private readonly pills = new Map<string, { target: PillTarget; pill: Pill }>();

  constructor(private readonly add: (target: PillTarget) => Pill) {}

  /** The targets with a pill now, for tests and logs. */
  targets(): PillTarget[] {
    return [...this.pills.values()].map((p) => p.target);
  }

  replaceAgents(agents: Iterable<AgentLike>): void {
    this.agents.clear();
    for (const agent of agents) if (!agent.archivedAt) this.agents.set(agent.id, agent.workspaceId || null);
    this.sync();
  }

  upsertAgent(agent: AgentLike): void {
    if (agent.archivedAt) return this.removeAgent(agent.id);
    this.agents.set(agent.id, agent.workspaceId || null);
    this.sync();
  }

  removeAgent(agentId: string): void {
    this.agents.delete(agentId);
    this.sync();
  }

  setBoards(boards: BoardSummary[]): void {
    this.boards = boards;
    this.sync();
  }

  clear(): void {
    this.agents.clear();
    this.boards = [];
    this.sync();
  }

  private sync(): void {
    const want = new Map<string, PillTarget>();
    for (const b of this.boards) {
      const workspaceId = b.owner ? this.agents.get(b.owner) : null;
      if (!b.owner || !workspaceId) continue;
      want.set(b.owner, {
        agentId: b.owner,
        workspaceId,
        board: b.id,
        waiting: Math.max(0, b.pins - b.queued),
        queued: b.queued,
      });
    }
    for (const [agentId, current] of [...this.pills]) {
      const next = want.get(agentId);
      if (next && next.workspaceId === current.target.workspaceId) continue;
      this.pills.delete(agentId);
      current.pill.remove();
    }
    for (const [agentId, target] of want) {
      const current = this.pills.get(agentId);
      if (!current) {
        this.pills.set(agentId, { target, pill: this.add(target) });
      } else if (JSON.stringify(current.target) !== JSON.stringify(target)) {
        current.target = target;
        current.pill.update(target);
      }
    }
  }
}

/** The maximum page size of the daemon for lists. */
const PAGE_LIMIT = 200;

type Paseo = PluginClientContext["paseo"];
type ListResult = Awaited<ReturnType<Paseo["agents"]["list"]>>;

async function allAgents(paseo: Paseo, first: ListResult): Promise<AgentLike[]> {
  const agents: AgentLike[] = first.entries.map((entry) => entry.agent);
  let page = first.pageInfo;
  while (page.hasMore && page.nextCursor) {
    const next = await paseo.agents.list({ page: { limit: PAGE_LIMIT, cursor: page.nextCursor } });
    agents.push(...next.entries.map((entry) => entry.agent));
    page = next.pageInfo;
  }
  return agents;
}

/**
 * Follows the agents of the host (archived ones left out) into `pills`: the whole list on start and after each
 * reconnect, single upserts and removals in between. Returns the stop function.
 */
export function followAgents(paseo: Paseo, pills: BoardPills, log: (error: unknown) => void): () => void {
  let stopped = false;
  let generation = 0;
  let stop: () => void = () => {};

  const load = (first: ListResult) => {
    const mine = ++generation;
    allAgents(paseo, first)
      .then((agents) => {
        if (!stopped && mine === generation) pills.replaceAgents(agents);
      })
      .catch(log);
  };

  (async () => {
    const first = await paseo.agents.list({ subscribe: {}, page: { limit: PAGE_LIMIT } });
    const subscription = first.subscription;
    if (stopped) return void (await subscription.release());
    load(first);
    const unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => load(snapshot),
      update: (message) => {
        if (message.type !== "agent_update" || stopped) return;
        const update = message.payload;
        if (update.kind === "upsert") pills.upsertAgent(update.agent);
        else pills.removeAgent(update.agentId);
      },
      error: log,
    });
    stop = () => {
      unsubscribe();
      void subscription.release();
    };
  })().catch(log);

  return () => {
    stopped = true;
    stop();
  };
}
