import {
  type PluginHandlerContext,
  type PluginServerContext,
  execCommand,
  spawnProcess,
  terminateProcess,
} from "@getpaseo/plugin/server";
import { accessSync, constants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchAgents } from "./server/agents";
import { BoardFeed } from "./server/board-feed";
import { followBoards } from "./server/boards";
import { getAttachment, getBoard, markSeen, putAnswer, putDraft } from "./server/core-api";
import { findSource } from "./server/checkout";
import { CoreServer, baseOf, mcpUrl, publicBase } from "./server/core";
import { DEFAULT_BINARY } from "./server/default-binary";
import { DEFAULT_PASEO } from "./server/default-paseo";
import { Delivery, deliverBoard } from "./server/deliver";
import { type Downloaded, cacheHome, downloadCore, goPlatform, releasesUrl } from "./server/download";
import { LabelMirror, labelArgs } from "./server/labels";
import { NameMirror } from "./server/names";
import { PACKAGED } from "./server/packaged";
import { VERSION } from "./server/version";
import { findPaseoCli } from "./server/paseo-cli";
import {
  type BoardSummary,
  MCP_SERVER,
  attachmentRpc,
  boardSubscription,
  boardsSubscription,
  coreUrlRpc,
  pinAnswerRpc,
  pinDraftRpc,
  pinSeenRpc,
  pinboardSettings,
} from "./shared/contracts";

type PaseoApi = PluginHandlerContext["paseo"];
type BoardsEvent = { base: string | null; boards: BoardSummary[]; error?: string };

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
  const log = (message: string) => console.error(`[agent-pinboard] ${message}`);

  const readSettings = async () => {
    const state = await settings.read();
    if (state.status !== "ready") throw new Error(`agent-pinboard settings: ${state.error}`);
    return state.values;
  };

  // A dev core (from a checkout) runs in a process group of its own: stopping it stops nix develop and the core it
  // built as well.
  const grouped = new WeakSet<object>();
  const core = new CoreServer(
    ({ command, args, cwd, group }) => {
      const child = spawnProcess(command, args, { stdio: "pipe", env: process.env, cwd, detached: group });
      if (group) grouped.add(child);
      return child;
    },
    async (child) => {
      if (grouped.has(child) && child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          // already gone
        }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => child.once("close", () => resolve()));
        }
        return;
      }
      await terminateProcess(child, "SIGTERM");
    },
    log,
    DEFAULT_BINARY,
    join(tmpdir(), "agent-pinboard-dev", "agent-pinboard"),
  );

  // A Git install from the stable branch or a release tag downloads the core of its version once and keeps it in the
  // cache; a failed download is tried again on the next use.
  let downloaded: Promise<Downloaded> | null = null;
  const downloadedCore = (version: string) => {
    if (!downloaded) {
      const platform = goPlatform();
      if (!platform) throw new Error(`agent-pinboard releases have no core for ${process.platform}-${process.arch}; set Binary`);
      downloaded = downloadCore({ version, goPlatform: platform, base: releasesUrl(), cache: cacheHome(), log });
      downloaded.catch(() => {
        downloaded = null;
      });
    }
    return downloaded;
  };

  // From a checkout, the plugin is the dev plugin: its core is the checkout with serve --dev web (contract section 9).
  // A Git install starts the Binary setting, else the core of its release, downloaded. A packaged plugin starts the
  // Binary setting, else DEFAULT_BINARY.
  const serveConfig = async (values: Awaited<ReturnType<typeof readSettings>>) => {
    const config = { binary: values.binary, state: values.state, port: values.port, listen: values.listen, publicUrl: values.publicUrl };
    if (PACKAGED) return config;
    const setting = values.checkout.trim();
    if (setting) return { ...config, checkout: setting };
    const source = await findSource();
    if ("checkout" in source) return { ...config, checkout: source.checkout };
    if (values.binary.trim()) return config;
    if (!VERSION) {
      throw new Error(
        `the Git install at ${source.git} comes from a commit no release made; install from the stable branch: ` +
          "paseo plugin update agent-pinboard --ref stable",
      );
    }
    const core = await downloadedCore(VERSION);
    return { ...config, binary: core.binary, web: core.web };
  };

  // The board label follows the owners the core reports; a label set by hand is a transfer (contract section 9).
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

  // Each board carries the session title of its owner as its name (contract section 9).
  const names = new NameMirror({
    writeName: async (board, name) => {
      if (!following) throw new Error("no core yet");
      const res = await fetch(new URL(`api/boards/${encodeURIComponent(board)}/name`, following.base), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: unknown };
        throw new Error(`${res.status}${typeof body.error === "string" ? ` ${body.error}` : ""}`);
      }
    },
    log,
  });

  // The latest Paseo client of the daemon, for sending the queues.
  let paseoApi: PaseoApi | null = null;

  // Implicit Go: the queue of a board goes to its owner once the owner is idle and the board quiet (contract
  // section 9).
  const delivery = new Delivery({
    deliver: async (board, ready) => {
      const paseo = paseoApi;
      if (!following || !paseo) return { ok: false, count: 0, message: "no core or no Paseo client yet" };
      return deliverBoard(following.base, board, (agentId, text) => paseo.agents.ref(agentId).send(text), ready);
    },
    log,
  });

  // The agents of the daemon, for the mirror and delivery. The daemon gives handlers and hooks one Paseo client per connection;
  // the watch runs on the first one seen and starts again on a later one after it failed.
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
    if (event.base) feed.setBoards(event.base, event.boards);
    else feed.setError(event.error ?? "no core");
  };

  // The board of each open native board (board.watch).
  const feed = new BoardFeed((base, id) => getBoard(base, id), log);

  // The base URL of the core: the Core URL setting, else the core this plugin starts. Whenever it changes, the plugin
  // follows the boards of the new one.
  let following: { base: string; stop: () => void } | null = null;
  const coreBase = async (): Promise<string> => {
    const values = await readSettings();
    const override = values.coreUrl.trim();
    feed.setView(values.publicUrl.trim() ? baseOf(values.publicUrl) : "");
    if (!override) {
      // a dev core set before: the started core is used again
      const base = baseOf(await core.url(await serveConfig(values)));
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
        names.setBoards(boards);
        delivery.setBoards(boards);
        publish({ base, boards });
      },
      log,
      fetch,
      undefined,
      (id) => feed.boardChanged(id),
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

  server.handle(boardSubscription, ({ agent }, { paseo, push, signal }) => {
    watch(paseo);
    const stop = feed.add(agent, (event) => void push(event));
    signal.addEventListener("abort", stop, { once: true });
    coreBase().catch((error) => publish({ base: null, boards: [], error: errorText(error) }));
  });

  // The answers of the native board go to the core the plugin follows.
  server.handle(pinDraftRpc, async ({ board, pin, draft }) => {
    await putDraft(await coreBase(), board, pin, draft);
    return {};
  });
  server.handle(pinAnswerRpc, async ({ board, pin, answer, seen }) => {
    const base = await coreBase();
    await putAnswer(base, board, pin, answer);
    if (seen) await markSeen(base, board, pin);
    return {};
  });
  server.handle(pinSeenRpc, async ({ board, pin }) => {
    await markSeen(await coreBase(), board, pin);
    return {};
  });
  server.handle(attachmentRpc, async ({ board, pin, n }) => getAttachment(await coreBase(), board, pin, n));

  server.handle(coreUrlRpc, async (_input, { paseo }) => {
    watch(paseo);
    const base = await coreBase();
    return { url: publicBase(base, (await readSettings()).publicUrl) };
  });

  // Every interactive agent gets the MCP server of the core on every launch, with the agent ID in the URL (contract
  // section 6). Never stored with the agent. The core keeps its port (the Port setting) across restarts, so the URL an
  // open agent holds stays valid.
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
    mirror.stop();
    names.stop();
    following?.stop();
    following = null;
    delivery.stop();
    subscribers.clear();
    feed.clear();
    await agentsWatch?.();
    await core.stop();
  };
}
