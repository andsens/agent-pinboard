import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { BoardSummary } from "../shared/contracts";

export interface AgentLike {
  readonly id: string;
  readonly workspaceId?: string | null;
  readonly archivedAt?: string | null;
}

export interface PillTarget {
  readonly agentId: string;
  readonly workspaceId: string;
  readonly board: string;
  readonly unseen: boolean;
}

export function pillText(target: Pick<PillTarget, "board" | "unseen">): { label: string; title: string } {
  return { label: "Pinboard", title: target.unseen ? `Board ${target.board}, something new` : `Board ${target.board}` };
}

export interface Pill {
  update(target: PillTarget): void;
  remove(): void;
}

export class BoardPills {
  private readonly agents = new Map<string, string | null>();
  private boards: BoardSummary[] = [];
  private readonly pills = new Map<string, { target: PillTarget; pill: Pill }>();

  constructor(private readonly add: (target: PillTarget) => Pill) {}

  /** For tests and logs. */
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
      want.set(b.owner, { agentId: b.owner, workspaceId, board: b.id, unseen: (b.unseen ?? 0) > 0 });
    }
    for (const [agentId, current] of [...this.pills]) {
      const next = want.get(agentId);
      // A pill stays in the workspace it was registered in.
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

/** The largest page the daemon gives for a list. */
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
