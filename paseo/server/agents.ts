import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { StatusAgent } from "./deliver";
import type { LabelledAgent } from "./labels";
import type { TitledAgent } from "./names";

/** An agent as the mirror and delivery read it. */
export type WatchedAgent = LabelledAgent & StatusAgent & TitledAgent;

/** The maximum page size of the daemon for agent lists. */
const PAGE_LIMIT = 200;

type PaseoApi = PluginHandlerContext["paseo"];
type ListResult = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;

export interface AgentEvents {
  replace(agents: WatchedAgent[]): void;
  upsert(agent: WatchedAgent): void;
  remove(agentId: string): void;
  error(error: unknown): void;
}

async function restOfList(paseo: PaseoApi, first: ListResult): Promise<WatchedAgent[]> {
  const agents: WatchedAgent[] = first.entries.map((entry) => entry.agent);
  let page = first.pageInfo;
  while (page.hasMore && page.nextCursor) {
    const next = await paseo.agents.list({ page: { limit: PAGE_LIMIT, cursor: page.nextCursor } });
    agents.push(...next.entries.map((entry) => entry.agent));
    page = next.pageInfo;
  }
  return agents;
}

/**
 * Follows the agents of the daemon (archived ones left out, as the list does by default): the whole list on start and
 * after each reconnect, single upserts and removals in between. Returns the stop function.
 */
export function watchAgents(paseo: PaseoApi, events: AgentEvents): () => Promise<void> {
  let stopped = false;
  let release: (() => Promise<void>) | null = null;
  let unsubscribe: (() => void) | null = null;
  let generation = 0;

  const load = (first: ListResult) => {
    const mine = ++generation;
    restOfList(paseo, first)
      .then((agents) => {
        if (!stopped && mine === generation) events.replace(agents);
      })
      .catch(events.error);
  };

  (async () => {
    const first = await paseo.agents.list({ subscribe: {}, page: { limit: PAGE_LIMIT } });
    const subscription = first.subscription;
    if (stopped) {
      await subscription.release();
      return;
    }
    release = () => subscription.release();
    load(first);
    unsubscribe = subscription.subscribe({
      snapshot: (snapshot) => load(snapshot),
      update: (message) => {
        if (message.type !== "agent_update" || stopped) return;
        const update = message.payload;
        if (update.kind === "upsert") events.upsert(update.agent);
        else events.remove(update.agentId);
      },
      error: events.error,
    });
  })().catch(events.error);

  return async () => {
    stopped = true;
    unsubscribe?.();
    await release?.();
  };
}
