import { type PluginHandlerContext, type PluginServerContext, execCommand } from "@getpaseo/plugin/server";
import { accessSync, constants, statSync } from "node:fs";
import { sep } from "node:path";
import { watchAgents } from "./server/agents";
import { nodeStorage } from "./server/board/node/storage";
import { BoardError, Store } from "./server/board/src/index";
import { BoardFeed } from "./server/board-feed";
import { BoardList } from "./server/boards";
import { DEFAULT_PASEO } from "./server/default-paseo";
import { Delivery, deliverBoard } from "./server/deliver";
import { LabelMirror, labelArgs } from "./server/labels";
import { stopLeftoverCore } from "./server/leftover-core";
import { NameMirror } from "./server/names";
import { findPaseoCli } from "./server/paseo-cli";
import { stateOf } from "./server/state";
import { agentTools, rules } from "./server/tools";
import { VERSION } from "./server/version";
import type { Board } from "./shared/board/types";
import {
  type BoardSummary,
  attachmentRpc,
  boardSubscription,
  boardsSubscription,
  pinAnswerRpc,
  pinDraftRpc,
  pinSeenRpc,
  pinboardSettings,
  storeRpc,
} from "./shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];
type BoardsEvent = { boards: BoardSummary[]; error?: string };

/** The name of the MCP server of the core of earlier versions; an agent that has it keeps it alone. */
const MCP_SERVER = "pinboard";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(pinboardSettings);
  const log = (message: string) => console.error(`[pinboard] ${message}`);

  const readSettings = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`Pinboard settings: ${state.error}`);
    return state.values;
  };

  // The store on the state directory of the State setting. This process is the one writer there, which the Node
  // storage needs. A failed first open is tried again on the next use. A failed switch to another directory leaves
  // everything on the one before, until the setting changes again.
  type Open = { state: string; store: Store; list: BoardList | null };
  let current: Open | null = null;
  let pending: { state: string; open: Promise<Open> } | null = null;
  let failedState: string | null = null;
  const open = async (state: string): Promise<Open> => {
    const stopped = await stopLeftoverCore(state);
    if (stopped) log(stopped);
    const store: Store = await Store.open(nodeStorage, state, {
      // the separator of the platform, which also tells the store what an absolute image path looks like
      sep,
      log: (line) => log(line),
      onChange: (board, list) => {
        if (current?.store !== store) return;
        current.list?.changed(board, list);
        feed.boardChanged(board);
      },
    });
    return { state, store, list: null };
  };
  const opened = async (): Promise<Open> => {
    const state = stateOf((await readSettings()).state);
    if (current?.state === state) return current;
    if (current && failedState === state) return current;
    if (pending?.state !== state) {
      const mine = { state, open: open(state) };
      pending = mine;
      mine.open.then(
        (next) => {
          if (pending !== mine) return;
          pending = null;
          failedState = null;
          current?.list?.stop();
          next.list = new BoardList(next.store, (boards) => publish({ boards }), log);
          current = next;
          log(`boards of ${state}${VERSION ? ` (plugin ${VERSION})` : ""}`);
        },
        (error: unknown) => {
          if (pending !== mine) return;
          pending = null;
          failedState = state;
          if (current) return log(`no boards on ${state}: ${errorText(error)}; staying on ${current.state}`);
          log(`no boards: ${errorText(error)}`);
          publish({ boards: [], error: errorText(error) });
        },
      );
    }
    const wait = pending!.open;
    try {
      await wait;
    } catch (error) {
      if (!current) throw error;
    }
    return current!;
  };
  const store = async () => (await opened()).store;

  // The board label follows the owners in the store; a label set by hand is a transfer (contract section 7).
  // The paseo CLI: the setting, else the CLI of the Paseo app the daemon runs from, else PATH; a failure backs off.
  const mirror = new LabelMirror({
    writeLabel: async (agentId, board) => {
      const values = await readSettings();
      const cli = findPaseoCli({
        setting: values.paseoCli,
        fallback: DEFAULT_PASEO,
        env: process.env.PASEO_CLI,
        script: process.argv[1],
        executable,
      });
      await execCommand(cli, labelArgs(agentId, board), { timeout: 15_000 });
    },
    transfer: async (board, agentId) => void (await (await store()).setOwner(board, agentId)),
    log,
  });

  // Each board carries the session title of its owner as its name (contract section 7).
  const names = new NameMirror({
    writeName: async (board, name) => void (await (await store()).setName(board, name)),
    log,
  });

  // The latest Paseo client of the daemon, for sending the queues.
  let paseoApi: PaseoApi | null = null;

  // Implicit Go: the queue of a board goes to its owner once the owner is idle and the board quiet (contract
  // section 7).
  // Answers a failed send could not put back go back to the store they were flushed from, also after a switch.
  const flushedFrom = new Map<string, Store>();
  const delivery = new Delivery({
    deliver: async (board, ready, unflush) => {
      const paseo = paseoApi;
      const from = (unflush && flushedFrom.get(board)) || current?.store;
      if (!from || !paseo) return { ok: false, count: 0, message: "no store or no Paseo client yet", ...(unflush ? { unflush } : {}) };
      const result = await deliverBoard(from, board, (agentId, text) => paseo.agents.ref(agentId).send(text), ready, unflush);
      if (result.unflush) flushedFrom.set(board, from);
      else flushedFrom.delete(board);
      return result;
    },
    log,
  });

  // The agents of the daemon, for the mirrors and delivery. The daemon gives handlers and hooks one Paseo client per
  // connection; the watch runs on the first one seen and starts again on a later one after it failed.
  let agentsWatch: (() => Promise<void>) | null = null;
  const watch = (paseo: PaseoApi) => {
    paseoApi = paseo;
    if (agentsWatch) return;
    agentsWatch = watchAgents(paseo, {
      replace: (agents) => {
        mirror.replaceAgents(agents);
        names.replaceAgents(agents);
        delivery.replaceAgents(agents);
      },
      upsert: (agent) => {
        mirror.upsertAgent(agent);
        names.upsertAgent(agent);
        delivery.upsertAgent(agent);
      },
      remove: (agentId) => {
        mirror.removeAgent(agentId);
        names.removeAgent(agentId);
        delivery.removeAgent(agentId);
      },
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
    if (event.error) return feed.setError(event.error);
    mirror.setBoards(event.boards);
    names.setBoards(event.boards);
    delivery.setBoards(event.boards);
    feed.setBoards(event.boards);
  };

  // The board of each open native board (board.watch); the library type of a board is the one the client draws.
  const feed = new BoardFeed(async (id) => {
    try {
      return (await (await store()).get(id)) as unknown as Board;
    } catch (error) {
      if (error instanceof BoardError && error.status === 404) return null;
      throw error;
    }
  }, log);

  // A changed State setting opens the store on the new directory, also after a failed switch to it.
  const stopSettings = settings.subscribe(() => {
    failedState = null;
    void store().catch(() => {});
  });

  server.handle(boardsSubscription, (_input, { paseo, push, signal }) => {
    watch(paseo);
    const send = (event: BoardsEvent) => void push(event);
    subscribers.add(send);
    if (state) send(state);
    signal.addEventListener("abort", () => subscribers.delete(send), { once: true });
    void store().catch(() => {});
  });

  server.handle(boardSubscription, ({ agent }, { paseo, push, signal }) => {
    watch(paseo);
    const stop = feed.add(agent, (event) => void push(event));
    signal.addEventListener("abort", stop, { once: true });
    void store().catch(() => {});
  });

  server.handle(pinDraftRpc, async ({ board, pin, draft }) => {
    const s = await store();
    await (draft ? s.putDraft(board, pin, draft) : s.deleteDraft(board, pin));
    return {};
  });
  server.handle(pinAnswerRpc, async ({ board, pin, answer, seen }) => {
    const s = await store();
    await (answer ? s.putAnswer(board, pin, answer) : s.deleteAnswer(board, pin));
    if (seen) await s.seen(board, pin);
    return {};
  });
  server.handle(pinSeenRpc, async ({ board, pin }) => {
    await (await store()).seen(board, pin);
    return {};
  });
  server.handle(attachmentRpc, async ({ board, pin, n }) => {
    const { type, data } = await (await store()).attachment(board, pin, n);
    return { type, data: Buffer.from(data).toString("base64") };
  });

  server.handle(storeRpc, async (_input, { paseo }) => {
    watch(paseo);
    return { state: (await opened()).state };
  });

  // Every interactive agent gets the tools and the instructions on every launch; neither is stored with the agent.
  const tools = agentTools(store);
  const instructions = rules();
  server.addHook("agent.open.before", async ({ request }, context) => {
    watch(context.paseo);
    // an agent that has a pinboard MCP server of its own would get a second set of tools and a second board
    if (request.purpose !== "interactive" || MCP_SERVER in request.mcpServers) return;
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), instructions],
    };
  });

  // At start, so that a core left from 0.3.0 is stopped and the boards are read. Delivery and the mirrors need a
  // Paseo client, which only an agent open, an RPC or a subscription brings: the server context has none.
  void store().catch(() => {});

  return async () => {
    stopSettings();
    mirror.stop();
    names.stop();
    current?.list?.stop();
    current = null;
    pending = null;
    delivery.stop();
    subscribers.clear();
    feed.clear();
    await agentsWatch?.();
  };
}
