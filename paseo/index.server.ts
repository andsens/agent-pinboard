import {
  type PluginHandlerContext,
  type PluginServerContext,
  execCommand,
  spawnProcess,
  terminateProcess,
} from "@getpaseo/plugin/server";
import { watchAgents } from "./server/agents";
import { followBoards } from "./server/boards";
import { CoreServer, baseOf, mcpUrl } from "./server/core";
import { DEFAULT_BINARY } from "./server/default-binary";
import { DEFAULT_PASEO } from "./server/default-paseo";
import { goBoard } from "./server/go";
import { LabelMirror, labelArgs } from "./server/labels";
import { type BoardSummary, MCP_SERVER, boardsSubscription, coreUrlRpc, goRpc, pinboardSettings } from "./shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];
type BoardsEvent = { base: string | null; boards: BoardSummary[]; error?: string };

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(pinboardSettings);
  const log = (message: string) => console.error(`[agent-pinboard] ${message}`);

  const readSettings = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`agent-pinboard settings: ${state.error}`);
    return state.values;
  };

  const core = new CoreServer(
    (command, args) => spawnProcess(command, args, { stdio: "pipe", env: process.env }),
    (child) => terminateProcess(child, "SIGTERM"),
    log,
    DEFAULT_BINARY,
  );

  // The board label follows the owners the core reports; a label set by hand is a transfer (contract section 9).
  const mirror = new LabelMirror({
    writeLabel: async (agentId, board) => {
      const values = await readSettings();
      await execCommand(values.paseoCli.trim() || DEFAULT_PASEO, labelArgs(agentId, board), { timeout: 15_000 });
    },
    transfer: async (board, agentId) => {
      if (!following) throw new Error("no core yet");
      const res = await fetch(new URL(`api/boards/${encodeURIComponent(board)}/owner`, following.base), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: agentId }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: unknown };
        throw new Error(`${res.status}${typeof body.error === "string" ? ` ${body.error}` : ""}`);
      }
    },
    log,
  });

  // The agents of the daemon, for the mirror. The daemon gives handlers and hooks one Paseo client per connection;
  // the watch runs on the first one seen and starts again on a later one after it failed.
  let agentsWatch: (() => Promise<void>) | null = null;
  const watch = (paseo: PaseoApi) => {
    if (agentsWatch) return;
    agentsWatch = watchAgents(paseo, {
      replace: (agents) => mirror.replaceAgents(agents),
      upsert: (agent) => mirror.upsertAgent(agent),
      remove: (agentId) => mirror.removeAgent(agentId),
      error: (error) => {
        log(`watching agents failed: ${errorText(error)}`);
        const stop = agentsWatch;
        agentsWatch = null;
        void stop?.();
      },
    });
  };

  // Subscribers of boards.watch and what they got last.
  const subscribers = new Set<(event: BoardsEvent) => void>();
  let state: BoardsEvent | null = null;
  const publish = (event: BoardsEvent) => {
    state = event;
    for (const push of subscribers) push(event);
  };

  // The base URL of the core: the Core URL setting, else the core this plugin starts. Whenever it changes, the plugin
  // follows the boards of the new one.
  let following: { base: string; stop: () => void } | null = null;
  const coreBase = async (): Promise<string> => {
    const values = await readSettings();
    const override = values.coreUrl.trim();
    if (!override) {
      // a dev core set before: the started core is used again
      const base = baseOf(await core.url(values));
      return follow(base);
    }
    await core.stop();
    return follow(baseOf(override));
  };
  const follow = (base: string): string => {
    if (following?.base === base) return base;
    following?.stop();
    const stop = followBoards(
      base,
      (boards) => {
        mirror.setBoards(boards);
        publish({ base, boards });
      },
      log,
    );
    following = { base, stop };
    return base;
  };

  // A changed setting applies at once to a plugin that already has a core.
  const stopSettings = settings.subscribe(async () => {
    if (!following) return;
    try {
      await coreBase();
    } catch (error) {
      publish({ base: null, boards: [], error: errorText(error) });
    }
  });

  server.handle(boardsSubscription, (_input, { paseo, push, signal }) => {
    watch(paseo);
    const send = (event: BoardsEvent) => void push(event);
    subscribers.add(send);
    if (state) send(state);
    signal.addEventListener("abort", () => subscribers.delete(send), { once: true });
    coreBase().catch((error) => send({ base: null, boards: [], error: errorText(error) }));
  });

  server.handle(coreUrlRpc, async (_input, { paseo }) => {
    watch(paseo);
    return { url: await coreBase() };
  });

  server.handle(goRpc, async ({ board }, { paseo }) => {
    watch(paseo);
    let base: string;
    try {
      base = await coreBase();
    } catch (error) {
      return { ok: false, count: 0, message: errorText(error) };
    }
    const result = await goBoard(base, board, (agentId, text) => paseo.agents.ref(agentId).send(text));
    log(`go on ${board}: ${result.ok ? `${result.count} answers sent` : result.message}`);
    return result;
  });

  // Every interactive agent gets the MCP server of the core at its current address on every launch, so a restarted
  // core on a new port reaches it too, with the agent ID in the URL (contract section 6). Never stored with the agent.
  server.addHook("agent.open.before", async ({ request }, context) => {
    watch(context.paseo);
    if (request.purpose !== "interactive" || MCP_SERVER in request.mcpServers) return;
    try {
      const url = mcpUrl(await coreBase(), request.agentId);
      return { ...request, mcpServers: { ...request.mcpServers, [MCP_SERVER]: { type: "http", url } } };
    } catch (error) {
      log(`no pinboard MCP server for agent ${request.agentId}: ${errorText(error)}`);
      return;
    }
  });

  return async () => {
    stopSettings();
    following?.stop();
    following = null;
    subscribers.clear();
    await agentsWatch?.();
    await core.stop();
  };
}
