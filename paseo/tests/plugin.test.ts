// The server entry against a stand-in for the plugin server of Paseo, with the Core URL setting at a local server.
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import { coreUrlRpc } from "../shared/contracts";

type Handler = (input: unknown, context: unknown) => Promise<unknown>;

/** A server that answers `GET /api/health` with `health`, and 404 for the rest. */
async function serve(health: unknown): Promise<Server> {
  const server = createServer((req, res) => {
    const found = req.url === "/api/health";
    res.writeHead(found ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(found ? health : {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** The plugin with `coreUrl` as its Core URL setting: its `agent.open.before` hook, its RPCs and its cleanup. */
function plugin(coreUrl: string) {
  const hooks = new Map<string, Handler>();
  const rpcs = new Map<unknown, Handler>();
  const values = { binary: "", state: "", port: "", coreUrl, paseoCli: "", checkout: "" };
  const cleanup = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} }),
    handle: (contract: unknown, handler: Handler) => rpcs.set(contract, handler),
    addHook: (name: string, handler: Handler) => hooks.set(name, handler),
  } as unknown as PluginServerContext);
  const context = { paseo: { agents: { list: async () => Promise.reject(new Error("no daemon")) } } };
  return {
    open: (request: object) => hooks.get("agent.open.before")!({ request }, context),
    coreUrl: () => rpcs.get(coreUrlRpc)!({}, context),
    cleanup,
  };
}

describe("the Core URL setting", () => {
  let server: Server;
  let stop: () => Promise<void>;
  afterEach(async () => {
    await stop();
    server.closeAllConnections();
    server.close();
  });
  const request = { agentId: "agent-1", purpose: "interactive", env: { REGION: "eu" }, mcpServers: {}, tools: [] };

  it("gives an agent PINBOARD_URL in its environment beside the MCP server", async () => {
    server = await serve({ name: "pinboard", version: "1.2.3", state: "/s" });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { open, cleanup } = plugin(`${base}/`);
    stop = cleanup;
    expect(await open(request)).toEqual({
      ...request,
      env: { REGION: "eu", PINBOARD_URL: base },
      mcpServers: { pinboard: { type: "http", url: `${base}/mcp?agent=agent-1` } },
    });
  });

  it("refuses a server that is no pinboard core, and gives the agent neither", async () => {
    server = await serve({ name: "other" });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const { open, coreUrl, cleanup } = plugin(url);
    stop = cleanup;
    await expect(coreUrl()).rejects.toThrow(`Core URL ${url} is no pinboard core`);
    expect(await open(request)).toBeUndefined();
  });
});
