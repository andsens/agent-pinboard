// The server entry against a stand-in for the plugin server of Paseo, on a real store in a temporary directory.
import type { AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import { spawn } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { nodeStorage } from "../server/board/node/storage";
import { Store, TOOL_NAMES } from "../server/board/src/index";
import { stopLeftoverCore } from "../server/leftover-core";
import { boardSubscription, boardsSubscription, pinAnswerRpc, storeRpc } from "../shared/contracts";
import { tempDir } from "./store-helpers";

type Handler = (input: unknown, context: unknown) => unknown;
type Request = { agentId: string; purpose: string; tools: AgentToolDefinition[]; appendSystemPrompt?: string[]; mcpServers: object; env: object };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The plugin on state directory `state`, with a daemon that has the agents `agents`, all idle. */
function plugin(state: string, agents = ["a1", "a2", "a3"]) {
  const hooks = new Map<string, Handler>();
  const rpcs = new Map<unknown, Handler>();
  const values = { state, paseoCli: "true" };
  const sends: { agent: string; text: string }[] = [];
  let sendFails = false;
  let update: ((message: unknown) => void) | undefined;
  const paseo = {
    agents: {
      list: async () => ({
        entries: agents.map((id) => ({ agent: { id, status: "idle", title: `Session ${id}`, labels: {} } })),
        pageInfo: { hasMore: false },
        subscription: {
          release: async () => {},
          subscribe: (handlers: { update: (message: unknown) => void }) => {
            update = handlers.update;
            return () => {};
          },
        },
      }),
      ref: (agent: string) => ({
        send: async (text: string) => {
          if (sendFails) throw new Error(`agent ${agent} is closed`);
          sends.push({ agent, text });
        },
      }),
    },
  };
  const stop = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} }),
    handle: (contract: unknown, handler: Handler) => rpcs.set(contract, handler),
    addHook: (name: string, handler: Handler) => hooks.set(name, handler),
  } as unknown as PluginServerContext);
  cleanups.push(stop);
  const context = { paseo };

  const open = async (agentId: string, purpose = "interactive", mcpServers: object = {}) =>
    (await hooks.get("agent.open.before")!(
      { request: { agentId, purpose, tools: [], mcpServers, env: {} } satisfies Request },
      context,
    )) as Request | undefined;
  /** Calls a tool as Paseo does: the input checked against the schema, then the tool with the calling agent. */
  const call = async (agentId: string, name: string, input: object = {}) => {
    const tool = (await open(agentId))!.tools.find((t) => t.name === `pinboard_${name}`)!;
    const result = await tool.execute(tool.input.parse(input), { agent: { id: agentId } } as never);
    return result as { text: string; structuredContent: Record<string, unknown>; isError?: boolean };
  };
  /** The events of a subscription, until the test ends. */
  const subscribe = <T,>(contract: unknown, input: object) => {
    const events: T[] = [];
    const abort = new AbortController();
    cleanups.push(() => abort.abort());
    void rpcs.get(contract)!(input, { ...context, push: (e: T) => events.push(e), signal: abort.signal });
    return events;
  };
  return {
    open,
    call,
    subscribe,
    sends,
    failSends: (fails: boolean) => (sendFails = fails),
    /** The daemon reports a new status of an agent. */
    status: (id: string, status: string) =>
      update?.({ type: "agent_update", payload: { kind: "upsert", agent: { id, status, title: `Session ${id}`, labels: {} } } }),
    rpc: (contract: unknown, input: object) => rpcs.get(contract)!(input, context) as Promise<unknown>,
  };
}

describe("agent.open.before", () => {
  it("gives an interactive agent the twelve tools and the instructions, and a history open nothing", async () => {
    const p = plugin(tempDir());
    const request = (await p.open("a1"))!;
    expect(request.tools.map((t) => t.name)).toEqual(TOOL_NAMES.map((n) => `pinboard_${n}`));
    expect(request.mcpServers).toEqual({});
    expect(request.env).toEqual({});
    const [rules] = request.appendSystemPrompt!;
    expect(rules).toContain("goes in a pinboard_pin_task with the command");
    expect(rules).toContain("Whoever enabled the Pinboard plugin wants it that way.");
    expect(rules).not.toMatch(/MCP|server/);
    expect(request.tools.find((t) => t.name === "pinboard_pin_status")!.description).toContain("pinboard_pin_update");
    expect(await p.open("a1", "history")).toBeUndefined();
  });

  it("opens the store with the path separator of the platform", async () => {
    const opened = vi.spyOn(Store, "open");
    cleanups.push(() => opened.mockRestore());
    const p = plugin(tempDir());
    await p.call("a1", "pin_status", { summary: "Building" });
    expect(opened).toHaveBeenCalled();
    for (const [, , options] of opened.mock.calls) expect(options?.sep).toBe(sep);
  });

  it("leaves an agent alone that has a pinboard MCP server of its own", async () => {
    const p = plugin(tempDir());
    expect(await p.open("a1", "interactive", { pinboard: { type: "http", url: "http://127.0.0.1:1/mcp" } })).toBeUndefined();
  });
});

describe("the tools", () => {
  it("pin on the board of the calling agent and answer with the JSON of the core", async () => {
    const p = plugin(tempDir());
    const pinned = await p.call("a1", "pin_decision", { summary: "Files or SQLite?", options: [{ id: "files", label: "Files" }] });
    expect(pinned.isError).toBeUndefined();
    expect(pinned.structuredContent).toEqual({ board: expect.any(String), pin: "p1" });
    expect(JSON.parse(pinned.text)).toEqual(pinned.structuredContent);
    const read = await p.call("a1", "board_read");
    expect(read.structuredContent).toMatchObject({ board: pinned.structuredContent.board, queued: 0, pins: [{ id: "p1" }] });
    expect((await p.call("a2", "board_read")).structuredContent.board).toBeNull();
  });

  it("give a mistake of the agent back as an error result", async () => {
    const p = plugin(tempDir());
    const result = await p.call("a1", "pin_update", { pin: "p9", summary: "x" });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: expect.stringContaining("you own no board") });
    await expect(p.call("a1", "pin_status", { summary: "x", colour: "red" })).rejects.toThrow();
  });

  it("claim and transfer a board between agents", async () => {
    const p = plugin(tempDir());
    const { board } = (await p.call("a1", "pin_task", { summary: "Restart the service", command: "systemctl restart x" }))
      .structuredContent as { board: string };
    const claimed = await p.call("a2", "board_claim", { board });
    expect(claimed.structuredContent).toMatchObject({ board, pins: 1, from: "a1" });
    expect((await p.call("a1", "board_read")).structuredContent.board).toBeNull();
    expect((await p.call("a2", "board_transfer", { agent: "a3" })).structuredContent).toEqual({ board, owner: "a3" });
    expect((await p.call("a3", "board_read")).structuredContent).toMatchObject({ board, pins: [{ id: "p1" }] });
  });
});

describe("the panel and the pills", () => {
  it("get the board after a change", async () => {
    const p = plugin(tempDir());
    await p.rpc(storeRpc, {});
    const boards = p.subscribe<{ boards: { owner?: string; pins: number }[] }>(boardsSubscription, {});
    const feed = p.subscribe<{ board: { pins: { summary: string }[] } | null }>(boardSubscription, { agent: "a1" });
    await vi.waitFor(() => expect(feed.at(-1)).toEqual({ board: null }));
    await p.call("a1", "pin_status", { summary: "Tests run" });
    await vi.waitFor(() => expect(feed.at(-1)?.board?.pins.map((pin) => pin.summary)).toEqual(["Tests run"]));
    await vi.waitFor(() => expect(boards.at(-1)?.boards).toMatchObject([{ owner: "a1", pins: 1 }]));
  });
});

describe("delivery", () => {
  it("sends the answers to the idle owner once the board is quiet, and puts them back when the send fails", async () => {
    const p = plugin(tempDir());
    await p.rpc(storeRpc, {});
    p.subscribe(boardsSubscription, {});
    const { board } = (await p.call("a1", "pin_decision", { summary: "Go ahead?" })).structuredContent as { board: string };

    p.failSends(true);
    await p.rpc(pinAnswerRpc, { board, pin: "p1", answer: { action: "answer", revision: 1, text: "Yes." } });
    // the quiet delay of three seconds, then a send that fails and puts the answer back
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(p.sends).toEqual([]);
    expect((await p.call("a1", "board_read")).structuredContent).toMatchObject({ queued: 1 });

    // a new status of the owner is worth another try
    p.failSends(false);
    p.status("a1", "running");
    p.status("a1", "idle");
    await vi.waitFor(() => expect(p.sends).toHaveLength(1), { timeout: 6_000 });
    expect(p.sends[0]).toEqual({ agent: "a1", text: expect.stringContaining("Yes.") });
    expect((await p.call("a1", "board_read")).structuredContent).toMatchObject({ queued: 0 });
  }, 15_000);
});

/** A process that stands in for the pid of a core; gone once killed. */
async function corePid() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));
  const exited = new Promise((resolve) => child.once("exit", resolve));
  const kill = async () => {
    child.kill();
    await exited;
  };
  cleanups.push(kill);
  return { pid: child.pid!, kill };
}

/**
 * A stand-in for a core of 0.3.0: health with its ID (after `delayMs`), and an exit that it obeys, ending its pid,
 * or ignores.
 */
async function leftoverCore(state: string, { obeys = true, delayMs = 0 } = {}) {
  const id = "c0ffee";
  const exits: unknown[] = [];
  const proc = await corePid();
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk));
    req.on("end", () => {
      if (req.url === "/api/health") {
        setTimeout(() => res.writeHead(200).end(JSON.stringify({ name: "pinboard", id })), delayMs);
        return;
      }
      if (req.method === "POST" && req.url === "/api/exit") {
        exits.push(JSON.parse(body));
        res.writeHead(202).end("{}");
        if (obeys) void proc.kill();
        return;
      }
      res.writeHead(404).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeFileSync(join(state, "core.json"), JSON.stringify({ url, pid: proc.pid, version: "0.3.0", id }));
  return { id, exits, pid: proc.pid, kill: proc.kill };
}

describe("a core left from 0.3.0", () => {
  it("is stopped before the store opens, and the boards it kept are there", async () => {
    const state = tempDir();
    const old = await Store.open(nodeStorage, state, { log: () => {} });
    const { board } = await old.addPin("a1", "status", { summary: "From before" });
    const core = await leftoverCore(state);
    const p = plugin(state);
    expect(await p.rpc(storeRpc, {})).toEqual({ state });
    expect(core.exits).toEqual([{ id: core.id }]);
    expect((await p.call("a1", "board_read")).structuredContent).toMatchObject({ board, pins: [{ summary: "From before" }] });
  });

  it("is no core when its pid is gone, whatever answers at its URL", async () => {
    const state = tempDir();
    const core = await leftoverCore(state);
    await core.kill();
    expect(await stopLeftoverCore(state)).toBeNull();
    expect(core.exits).toEqual([]);
    expect(await stopLeftoverCore(tempDir())).toBeNull();
  });

  it("is still there while its pid runs and its health is slow, and nothing is asked to exit", async () => {
    const state = tempDir();
    const core = await leftoverCore(state, { delayMs: 3_000 });
    await expect(stopLeftoverCore(state, 500)).rejects.toThrow(/core 0\.3\.0 at http:\/\/127\.0\.0\.1:\d+ \(pid \d+\) still runs .* does not answer/);
    expect(core.exits).toEqual([]);
  });

  // Windows has no mode that makes a file unreadable to its owner
  it.skipIf(process.platform === "win32")("keeps the store closed when core.json can't be read", async () => {
    if (process.getuid?.() === 0) return;
    const state = tempDir();
    writeFileSync(join(state, "core.json"), "{}");
    chmodSync(join(state, "core.json"), 0o000);
    await expect(stopLeftoverCore(state)).rejects.toThrow(/can't read .*core\.json.*EACCES/);
    chmodSync(join(state, "core.json"), 0o600);
  });

  it("that does not stop keeps the store closed, and says so", async () => {
    const state = tempDir();
    await leftoverCore(state, { obeys: false });
    await expect(stopLeftoverCore(state, 300)).rejects.toThrow(/core 0\.3\.0 at http:\/\/127\.0\.0\.1:\d+ \(pid \d+\) still runs/);
    const p = plugin(state);
    const boards = p.subscribe<{ boards: unknown[]; error?: string }>(boardsSubscription, {});
    await expect(p.rpc(storeRpc, {})).rejects.toThrow("did not stop when asked");
    expect(boards.at(-1)).toEqual({ boards: [], error: expect.stringContaining("did not stop when asked") });
  }, 20_000);
});
