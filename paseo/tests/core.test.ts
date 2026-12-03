import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CoreServer,
  type Launch,
  baseOf,
  checkCore,
  commandLine,
  launchOf,
  listenAddr,
  listeningUrl,
  mcpUrl,
  serveArgs,
  stateHome,
  stopChild,
  stopListener,
} from "../server/core";

const spawnIt = ({ command, args }: Launch) => spawn(command, args, { stdio: "pipe" }) as ChildProcessWithoutNullStreams;
const terminate = async (child: ChildProcessWithoutNullStreams) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.kill("SIGTERM");
  });
};
// as terminateProcess of the SDK: the signal, without waiting for the exit
const signalIt = async (child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => void child.kill(signal);

/** A program on a free port, for what a core or another program answers. */
async function standIn(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

function script(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pinboard-core-"));
  const path = join(dir, "pinboard");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// What an empty State setting gives: the directory of the system the tests run on. Only an argument here, never opened.
const STATE = ["--state", stateHome()];

describe("the state directory of the Paseo core", () => {
  it("is paseo in the state directory of pinboard, by the convention of the system", () => {
    // the table of TestStateDirByOS in main_test.go, and of stateHome in claude-code/tests/core.test.ts
    const env = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", HOME: "/home/u", XDG_STATE_HOME: "/xdg" };
    const home = { HOME: "/home/u" };
    const cases: [NodeJS.Platform, NodeJS.ProcessEnv, string][] = [
      ["win32", env, "C:\\Users\\u\\AppData\\Local\\pinboard\\paseo"],
      ["darwin", env, "/home/u/Library/Application Support/pinboard/paseo"],
      ["linux", env, "/xdg/pinboard/paseo"],
      ["linux", home, "/home/u/.local/state/pinboard/paseo"],
      ["freebsd", home, "/home/u/.local/state/pinboard/paseo"],
      // an empty XDG_STATE_HOME counts as none; a relative one is used as it is, for the core to resolve
      ["linux", { ...home, XDG_STATE_HOME: "" }, "/home/u/.local/state/pinboard/paseo"],
      ["linux", { ...home, XDG_STATE_HOME: "xdg" }, "xdg/pinboard/paseo"],
      // clean, as the core reports it
      ["linux", { XDG_STATE_HOME: "/xdg//state/" }, "/xdg/state/pinboard/paseo"],
      ["win32", { LOCALAPPDATA: "C:/Users/u/AppData/Local\\" }, "C:\\Users\\u\\AppData\\Local\\pinboard\\paseo"],
    ];
    for (const [platform, variables, want] of cases) {
      expect(`${platform}: ${stateHome(platform, variables)}`).toBe(`${platform}: ${want}`);
    }
    expect(() => stateHome("win32", { HOME: "/home/u", USERPROFILE: "C:\\Users\\u" })).toThrow(/LOCALAPPDATA is not set/);
    expect(() => stateHome("win32", { LOCALAPPDATA: "" })).toThrow(/LOCALAPPDATA is not set/);
    expect(() => stateHome("darwin", { XDG_STATE_HOME: "/xdg" })).toThrow(/HOME is not set/);
    expect(() => stateHome("linux", {})).toThrow(/HOME is not set/);
    expect(() => stateHome("linux", { HOME: "" })).toThrow(/HOME is not set/);
  });
});

describe("serve arguments and URLs", () => {
  it("listens on port 48790, with the State setting as --state, also for a checkout", () => {
    expect(serveArgs({ binary: "", state: "" })).toEqual(["serve", "--listen", "127.0.0.1:48790", ...STATE]);
    expect(serveArgs({ binary: "", state: "  ", port: "0" })).toEqual(["serve", "--listen", "127.0.0.1:0", ...STATE]);
    expect(serveArgs({ binary: "", state: " /s " })).toEqual(["serve", "--listen", "127.0.0.1:48790", "--state", "/s"]);
    expect(serveArgs({ binary: "", state: "/s", checkout: "/src/pb", port: "9001" })).toEqual([
      "serve",
      "--listen",
      "127.0.0.1:9001",
      "--state",
      "/s",
    ]);
  });
  it("expands a leading ~ in the Binary and State settings", () => {
    const home = homedir();
    expect(serveArgs({ binary: "", state: " ~/boards " }).slice(-2)).toEqual(["--state", join(home, "boards")]);
    expect(serveArgs({ binary: "", state: "~" }).at(-1)).toBe(home);
    expect(serveArgs({ binary: "", state: "~other/boards" }).at(-1)).toBe("~other/boards");
    expect(launchOf({ binary: "~/bin/pinboard", state: "" }, "/nix/pb", "/tmp/pb").command).toBe(join(home, "bin", "pinboard"));
    expect(launchOf({ binary: "~/bin/pinboard", state: "", checkout: "/src/pb" }, "/nix/pb", "/tmp/pb").command).toBe(join(home, "bin", "pinboard"));
  });
  it("expands a leading ~ in the Checkout setting", () => {
    const launch = launchOf({ binary: "", state: "", checkout: " ~/src/pb " }, "/nix/pb", "/tmp/pb");
    expect(launch.cwd).toBe(join(homedir(), "src", "pb"));
    expect(launch.args[1]).toBe(join(homedir(), "src", "pb"));
  });
  it("reads the Port setting", () => {
    expect(listenAddr(undefined)).toBe("127.0.0.1:48790");
    expect(listenAddr(" ")).toBe("127.0.0.1:48790");
    expect(listenAddr(" 0 ")).toBe("127.0.0.1:0");
    expect(listenAddr("65535")).toBe("127.0.0.1:65535");
    expect(() => listenAddr("65536")).toThrow(/Port "65536" is no port/);
    expect(() => listenAddr("abc")).toThrow(/is no port/);
  });
  it("starts the plugin core from the binary, and a dev core from the checkout", () => {
    expect(launchOf({ binary: "", state: "" }, "/nix/pb", "/tmp/pb")).toEqual({ command: "/nix/pb", args: ["serve", "--listen", "127.0.0.1:48790", ...STATE], group: false });
    expect(launchOf({ binary: "/b/pb", state: "" }, "/nix/pb", "/tmp/pb")).toEqual({
      command: "/b/pb",
      args: ["serve", "--listen", "127.0.0.1:48790", ...STATE],
      group: false,
    });
    expect(launchOf({ binary: "/b/pb", state: "", checkout: "/src/pb" }, "/nix/pb", "/tmp/pb")).toEqual({
      command: "/b/pb",
      args: ["serve", "--listen", "127.0.0.1:48790", ...STATE],
      cwd: "/src/pb",
      group: true,
    });
    expect(launchOf({ binary: "", state: "", checkout: "/src/pb" }, "/nix/pb", "/tmp/pb")).toEqual({
      command: "nix",
      args: ["develop", "/src/pb", "--command", "sh", "-c", 'go build -o "$0" . && exec "$0" "$@"', "/tmp/pb", "serve", "--listen", "127.0.0.1:48790", ...STATE],
      cwd: "/src/pb",
      group: true,
    });
  });
  it("reads the listening line", () => {
    expect(listeningUrl("listening http://127.0.0.1:41234")).toBe("http://127.0.0.1:41234");
    expect(listeningUrl("listening on 41234")).toBeNull();
  });
  it("makes a base of a core URL", () => {
    expect(baseOf("http://127.0.0.1:41234")).toBe("http://127.0.0.1:41234/");
    expect(baseOf(" http://127.0.0.1:8000/?board=b-1#x ")).toBe("http://127.0.0.1:8000/");
    expect(baseOf("http://h/pinboard")).toBe("http://h/pinboard/");
  });
  it("puts the agent in the MCP URL", () => {
    expect(mcpUrl("http://127.0.0.1:41234/", "7e19/x y")).toBe("http://127.0.0.1:41234/mcp?agent=7e19%2Fx+y");
  });
});

describe("checkCore", () => {
  it("takes a pinboard core, and refuses another answer, another status, no answer and nobody listening", async () => {
    const answers: Record<string, [number, string]> = {
      "/core/api/health": [200, '{"name":"pinboard","version":"1.2.3","state":"/s"}'],
      "/other/api/health": [200, '{"name":"other"}'],
      "/text/api/health": [200, "ok"],
      "/old/api/health": [204, ""],
    };
    const server = createServer((req, res) => {
      const answer = answers[req.url ?? ""];
      if (answer) res.writeHead(answer[0]).end(answer[1]); // any other path is never answered
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await expect(checkCore(`${origin}/core/`)).resolves.toBeUndefined();
      for (const path of ["other", "text", "old", "silent"]) {
        await expect(checkCore(`${origin}/${path}/`, 200)).rejects.toThrow(`Core URL ${origin}/${path}/ is no pinboard core`);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
    await expect(checkCore(`${origin}/core/`)).rejects.toThrow(/is no pinboard core/);
  });
});

describe("CoreServer", () => {
  it("starts the core once, reads its URL, and stops it", async () => {
    const bin = script(`echo "$@" > "$(dirname "$0")/args"; echo "listening http://127.0.0.1:5555"; exec sleep 30`);
    const logs: string[] = [];
    const core = new CoreServer(spawnIt, terminate, (m) => logs.push(m));
    const config = { binary: bin, state: "/tmp/s" };
    const [a, b] = await Promise.all([core.url(config), core.url(config)]);
    expect(a).toBe("http://127.0.0.1:5555");
    expect(b).toBe(a);
    expect(logs.filter((l) => l.startsWith("serving"))).toHaveLength(1);
    await core.stop();
  });

  it("restarts the core when the binary or the state directory changes", async () => {
    const one = script(`echo "listening http://127.0.0.1:1111"; exec sleep 30`);
    const two = script(`echo "listening http://127.0.0.1:2222"; exec sleep 30`);
    const core = new CoreServer(spawnIt, terminate);
    expect(await core.url({ binary: one, state: "" })).toBe("http://127.0.0.1:1111");
    expect(await core.url({ binary: two, state: "" })).toBe("http://127.0.0.1:2222");
    await core.stop();
  });

  it("fails on an unexpected first line, an early exit, a missing binary and a silent core", async () => {
    const core = new CoreServer(spawnIt, terminate, () => {}, "pinboard", "pinboard-dev", 300);
    await expect(core.url({ binary: script(`echo hello; exec sleep 30`), state: "" })).rejects.toThrow(/unexpected first line "hello"/);
    await expect(core.url({ binary: script(`echo "no state dir" >&2; exit 3`), state: "" })).rejects.toThrow(/exited \(3\).*no state dir/);
    await expect(core.url({ binary: "/nonexistent/pinboard", state: "" })).rejects.toThrow(/ENOENT/);
    await expect(core.url({ binary: script(`exec sleep 30`), state: "" })).rejects.toThrow(/no "listening" line within 300 ms/);
    for (const line of ["/s is served by the core at http://127.0.0.1:9001 (pid 7, version 1.2.3)", "/s is locked by another core, which doesn't answer"]) {
      const bin = script(`echo "pinboard: ${line}" >&2; exit 1`);
      const error: Error = await core.url({ binary: bin, state: "/s" }).then(
        () => new Error("started"),
        (e) => e,
      );
      expect(error.message).toMatch(/\/s is .* Another core serves the state directory: .*pinboard-dev.*started by hand or left behind.* stop that core with: /);
      // the binary the plugin started, which a release install has in no PATH
      expect(error.message.endsWith(`stop that core with: ${bin} stop --state /s`)).toBe(true);
    }
    await core.stop();
  });

  it("names the stop command with the binary it starts and the state directory, quoted for the shell", async () => {
    const lock = `echo "pinboard: it is served by the core at http://127.0.0.1:9001 (pid 7, version 1.2.3)" >&2; exit 1`;
    const hint = async (core: CoreServer, config: Parameters<CoreServer["url"]>[0]) => {
      const message: string = await core.url(config).then(
        () => "started",
        (e: Error) => e.message,
      );
      return message.slice(message.indexOf("stop that core with: "));
    };
    const core = () => new CoreServer(spawnIt, terminate, () => {}, script(lock), "/tmp/dev core/pinboard");
    // the default path of macOS has a space
    expect(await hint(core(), { binary: "", state: "/Users/u/Library/Application Support/pinboard/paseo" })).toMatch(
      /^stop that core with: \S+\/pinboard stop --state '\/Users\/u\/Library\/Application Support\/pinboard\/paseo'$/,
    );
    // a relative state directory as the core resolves it
    expect(await hint(core(), { binary: "", state: "rel dir" })).toContain(` stop --state '${join(process.cwd(), "rel dir")}'`);
    // a name on PATH stays a name
    const onPath = new CoreServer(() => spawnIt({ command: script(lock), args: [], group: false }), terminate, () => {}, "pinboard");
    expect(await hint(onPath, { binary: "", state: "/s" })).toBe("stop that core with: pinboard stop --state /s");
    // a dev core is the one built from the checkout
    const dev = new CoreServer(() => spawnIt({ command: script(lock), args: [], group: false }), terminate, () => {}, "pinboard", "/tmp/dev core/pinboard");
    expect(await hint(dev, { binary: "", state: "/s", checkout: "/c" })).toBe("stop that core with: '/tmp/dev core/pinboard' stop --state /s");

    expect(commandLine(["/opt/it's/pinboard", "stop", "--state", "/a b"], "linux")).toBe(`'/opt/it'\\''s/pinboard' stop --state '/a b'`);
    expect(commandLine(["C:\\bin\\pinboard.exe", "stop", "--state", "C:\\Users\\a b\\it's"], "win32")).toBe("C:\\bin\\pinboard.exe stop --state 'C:\\Users\\a b\\it''s'");
    expect(commandLine(["C:\\Program Files\\pinboard.exe", "stop"], "win32")).toBe("& 'C:\\Program Files\\pinboard.exe' stop");
  });

  it("says who holds the port: a core from before the lock by its bare 204 and its board list, with the command that stops the holder", async () => {
    const taken = (port: number) => script(`echo "pinboard: 127.0.0.1:${port} is taken by another program (address already in use)" >&2; exit 1`);
    const other = /Another program holds the port: stop it, or set another Port in the Pinboard settings$/;
    const boards = (res: ServerResponse) => res.writeHead(200).end('{"boards":[]}');
    const answers: [string, (req: IncomingMessage, res: ServerResponse) => void, RegExp, string[]][] = [
      [
        "an earlier core",
        (req, res) => (req.url === "/api/health" ? res.writeHead(204).end() : boards(res)),
        /address already in use.* A core of an earlier version still runs on port \d+, .*may belong to a Paseo or a Claude Code session with an older pinboard plugin, which starts it again: update or close that first, then stop the core with: /,
        ["GET /api/health", "GET /api/boards"],
      ],
      ["a core of today", (_, res) => res.writeHead(200).end('{"name":"pinboard","version":"1.2.3","state":"/s","id":"x"}'), other, ["GET /api/health"]],
      ["another program", (_, res) => res.writeHead(404).end(), other, ["GET /api/health"]],
      // a bare 204 alone is no core
      ["a program that answers 204 to everything", (_, res) => res.writeHead(204).end(), other, ["GET /api/health", "GET /api/boards"]],
      ["a program with a 204 and another list", (req, res) => (req.url === "/api/health" ? res.writeHead(204).end() : res.writeHead(200).end("[]")), other, ["GET /api/health", "GET /api/boards"]],
    ];
    for (const [what, answer, want, asks] of answers) {
      const asked: string[] = [];
      const program = await standIn((req, res) => {
        asked.push(`${req.method} ${req.url}`);
        answer(req, res);
      });
      try {
        const error: Error = await new CoreServer(spawnIt, terminate).url({ binary: taken(program.port), state: "/s", port: String(program.port) }).then(
          () => new Error("started"),
          (e) => e,
        );
        expect(`${what}: ${error.message}`).toMatch(want);
        expect(error.message.includes("set another Port")).toBe(what !== "an earlier core");
        // the holder of the port goes, and no other process of that name
        if (what === "an earlier core") expect(error.message.endsWith(`stop the core with: ${stopListener(String(program.port))}`)).toBe(true);
        expect(error.message).not.toMatch(/pkill|taskkill/);
        expect(asked, what).toEqual(asks);
      } finally {
        program.close();
      }
    }
    // nobody answers there any more
    const { port } = await standIn(() => {}).then((p) => (p.close(), p));
    await expect(new CoreServer(spawnIt, terminate).url({ binary: taken(port), state: "/s", port: String(port) })).rejects.toThrow(/set another Port in the Pinboard settings$/);

    expect(stopListener("48790", "linux")).toBe("fuser -k -TERM 48790/tcp");
    expect(stopListener("48790", "darwin")).toBe("lsof -ti tcp:48790 -s tcp:LISTEN | xargs kill");
    expect(stopListener("48790", "win32")).toBe("Stop-Process -Id (Get-NetTCPConnection -LocalPort 48790 -State Listen).OwningProcess");
  });

  it("keeps a failed start for a while: the uses that follow fail the same way and start nothing", async () => {
    const program = await standIn((_, res) => res.writeHead(404).end());
    const bin = script(`echo "pinboard: 127.0.0.1:${program.port} is taken by another program (address already in use)" >&2; exit 1`);
    const spawned = vi.fn(spawnIt);
    const core = new CoreServer(spawned, terminate, () => {}, "pinboard", "pinboard-dev", undefined, undefined, 400);
    const config = { binary: bin, state: "/s", port: String(program.port) };
    const failure = () => core.url(config).then(() => new Error("started"), (e: Error) => e);
    try {
      const first = await failure();
      expect(first.message).toMatch(/Another program holds the port/);
      // every agent launch asks for the core
      expect(await failure()).toBe(first);
      expect(await failure()).toBe(first);
      expect(spawned).toHaveBeenCalledTimes(1);
      // a changed setting starts at once, and drops the failure
      const ok = script(`echo "listening http://127.0.0.1:5555"; exec sleep 30`);
      expect(await core.url({ ...config, binary: ok })).toBe("http://127.0.0.1:5555");
      expect(await failure()).not.toBe(first);
      expect(spawned).toHaveBeenCalledTimes(3);
      // so does a stop
      await core.stop();
      await failure();
      expect(spawned).toHaveBeenCalledTimes(4);
      // and the time
      await new Promise((resolve) => setTimeout(resolve, 450));
      await failure();
      expect(spawned).toHaveBeenCalledTimes(5);
    } finally {
      await core.stop();
      program.close();
    }
  });

  it("keeps no failure of a start that a stop ended", async () => {
    const bin = script(`exec sleep 30`);
    const core = new CoreServer(spawnIt, terminate);
    const url = core.url({ binary: bin, state: "" });
    url.catch(() => {});
    await vi.waitFor(() => expect(core["running"]?.child).toBeDefined());
    await core.stop();
    await expect(url).rejects.toThrow(/exited \(SIGTERM\)/);
    const ok = core.url({ binary: bin, state: "" });
    ok.catch(() => {});
    await vi.waitFor(() => expect(core["running"]?.child).toBeDefined());
    await core.stop();
  });

  it("restarts the core when the port changes", async () => {
    const bin = script(`echo "listening http://$3"; exec sleep 30`);
    const core = new CoreServer(spawnIt, terminate);
    expect(await core.url({ binary: bin, state: "" })).toBe("http://127.0.0.1:48790");
    expect(await core.url({ binary: bin, state: "", port: "9123" })).toBe("http://127.0.0.1:9123");
    await core.stop();
  });

  it("stops only once the core is gone, so the next core of the state directory gets the lock", async () => {
    const bin = script(`echo "listening http://127.0.0.1:4444"; exec sleep 30`);
    const core = new CoreServer(spawnIt, signalIt);
    await core.url({ binary: bin, state: "" });
    const child = core["running"]!.child;
    await core.stop();
    expect(child.signalCode).toBe("SIGTERM");
  });

  it("stops a Binary that is a script without exec: the script is gone while its core keeps the streams open", async () => {
    const bin = script(`echo "listening http://127.0.0.1:4444"; sleep 4`);
    const core = new CoreServer(spawnIt, signalIt);
    await core.url({ binary: bin, state: "" });
    const child = core["running"]!.child;
    const closed = vi.fn();
    child.once("close", closed);
    const before = Date.now();
    await core.stop();
    expect(Date.now() - before).toBeLessThan(2000);
    expect(child.signalCode).toBe("SIGTERM");
    expect(closed).not.toHaveBeenCalled();
  });

  it("stops when the signal can't be sent, as a taskkill that fails", async () => {
    const bin = script(`echo "listening http://127.0.0.1:4444"; exec sleep 30`);
    const core = new CoreServer(
      spawnIt,
      async (child, signal) => {
        if (signal === "SIGTERM") throw new Error("taskkill: exit 1");
        child.kill(signal);
      },
      () => {},
      "pinboard",
      "pinboard-dev",
      undefined,
      100,
    );
    await core.url({ binary: bin, state: "" });
    const child = core["running"]!.child;
    await expect(core.stop()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"));
  });

  it("kills a core that does not exit on the signal, and carries on", async () => {
    const bin = script(`trap '' TERM; echo "listening http://127.0.0.1:4444"; while :; do sleep 0.1; done`);
    const logs: string[] = [];
    const signals: string[] = [];
    const core = new CoreServer(
      spawnIt,
      async (child, signal) => {
        signals.push(signal);
        child.kill(signal);
      },
      (m) => logs.push(m),
      "pinboard",
      "pinboard-dev",
      undefined,
      300,
    );
    await core.url({ binary: bin, state: "" });
    const child = core["running"]!.child;
    await core.stop();
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(logs).toContain("pinboard serve did not exit within 300 ms: killing it");
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"));
  });

  it("starts a new core after the old one exited", async () => {
    const bin = script(`echo "listening http://127.0.0.1:3333"; sleep 0.2`);
    const core = new CoreServer(spawnIt, terminate);
    expect(await core.url({ binary: bin, state: "" })).toBe("http://127.0.0.1:3333");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(core["running"]).toBeNull();
    expect(await core.url({ binary: bin, state: "" })).toBe("http://127.0.0.1:3333");
    await core.stop();
  });
});

describe("a core left on the state directory", () => {
  // A start that fails on the lock while `left` exists, naming the core at `origin`; a core once it is gone.
  // The exit is answered after `hold`.
  const world = async (
    file: (origin: string) => unknown,
    health: unknown = { name: "pinboard", version: "1.2.3", state: "/elsewhere", id: "id-1" },
    exit = 202,
    hold: Promise<void> = Promise.resolve(),
  ) => {
    const state = mkdtempSync(join(tmpdir(), "pinboard-state-"));
    const left = join(state, "left");
    writeFileSync(left, "");
    const asked: string[] = [];
    const core = await standIn((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        asked.push(`${req.method} ${req.url} ${body}`.trim());
        if (req.method === "GET") return void res.writeHead(200).end(JSON.stringify(health));
        void hold.then(() => {
          if (exit === 202) rmSync(left);
          res.writeHead(exit).end();
        });
      });
    });
    if (file(core.origin) !== undefined) writeFileSync(join(state, "core.json"), JSON.stringify(file(core.origin)));
    const bin = script(
      `if [ -e "${left}" ]; then echo "pinboard: ${state} is served by the core at ${core.origin} (pid 7, version 1.2.3)" >&2; exit 1; fi\n` +
        `echo "listening http://127.0.0.1:5555"; exec sleep 30`,
    );
    return { config: { binary: bin, state }, state, left, asked, origin: core.origin, close: core.close };
  };
  const named = (origin: string) => ({ url: origin, pid: 7, version: "1.2.3", id: "id-1" });
  const exits = [`GET /api/health`, `POST /api/exit {"id":"id-1"}`];

  it("is asked to exit by the ID of its core.json at the first start, which then starts once more", async () => {
    const w = await world(named);
    const logs: string[] = [];
    const core = new CoreServer(spawnIt, terminate, (m) => logs.push(m));
    try {
      expect(await core.url(w.config)).toBe("http://127.0.0.1:5555");
      expect(w.asked).toEqual(exits);
      expect(logs).toContain(`asked the core left on ${w.state} to exit; starting once more`);
    } finally {
      await core.stop();
      w.close();
    }
  });

  it("stays when it is not the core of the core.json, and the start fails as before", async () => {
    const cases: [string, Parameters<typeof world>, string[]][] = [
      ["no core.json", [() => undefined], []],
      ["a core.json without an ID", [(origin) => ({ url: origin, pid: 7, version: "1.2.3" })], []],
      ["a core of another ID at the URL", [(origin) => ({ ...named(origin), id: "id-0" })], ["GET /api/health"]],
      ["another program at the URL", [named, { name: "other", id: "id-1" }], ["GET /api/health"]],
      ["a core that refuses the exit", [named, undefined, 409], exits],
    ];
    for (const [what, args, asked] of cases) {
      const w = await world(...args);
      const core = new CoreServer(spawnIt, terminate, () => {}, "pinboard", "pinboard-dev", undefined, undefined, 0);
      try {
        await expect(core.url(w.config), what).rejects.toThrow(/is served by the core at .* Another core serves the state directory/);
        expect(w.asked, what).toEqual(asked);
        // the next use starts again, and asks nothing
        await expect(core.url(w.config), what).rejects.toThrow(/is served by the core at/);
        expect(w.asked, what).toEqual(asked);
      } finally {
        await core.stop();
        w.close();
      }
    }
  });

  it("stays at a later start: it belongs to another plugin that runs", async () => {
    const w = await world(named);
    rmSync(w.left);
    const core = new CoreServer(spawnIt, terminate);
    try {
      await core.url(w.config);
      // the core exits by itself, as one that another plugin asked to exit, and that plugin starts its own
      const child = core["running"]!.child;
      await new Promise<void>((resolve) => {
        child.once("close", () => resolve());
        child.kill("SIGTERM");
      });
      writeFileSync(w.left, "");
      await expect(core.url(w.config)).rejects.toThrow(/is served by the core at/);
      expect(w.asked).toEqual([]);
    } finally {
      await core.stop();
      w.close();
    }
  });

  it("is asked to exit at the start after a stop, where it is what the stop left behind", async () => {
    const w = await world(named);
    rmSync(w.left);
    const core = new CoreServer(spawnIt, terminate);
    try {
      await core.url(w.config);
      await core.stop();
      writeFileSync(w.left, "");
      expect(await core.url(w.config)).toBe("http://127.0.0.1:5555");
      expect(w.asked).toEqual(exits);
    } finally {
      await core.stop();
      w.close();
    }
  });

  it("stays at the start after a stop of the core of another state directory: a changed State setting", async () => {
    const w = await world(named);
    const core = new CoreServer(spawnIt, terminate);
    try {
      // the own core, on the directory of the setting before
      await core.url({ binary: script(`echo "listening http://127.0.0.1:4444"; exec sleep 30`), state: "/elsewhere" });
      // the core on the new directory was started by hand
      await expect(core.url(w.config)).rejects.toThrow(/is served by the core at/);
      expect(w.asked).toEqual([]);
    } finally {
      await core.stop();
      w.close();
    }
  });

  it("is asked to exit at the next start on its directory, also after a core on another directory", async () => {
    const w = await world(named);
    rmSync(w.left);
    const core = new CoreServer(spawnIt, terminate);
    try {
      await core.url(w.config);
      await core.url({ binary: script(`echo "listening http://127.0.0.1:4444"; exec sleep 30`), state: "/elsewhere" });
      writeFileSync(w.left, "");
      expect(await core.url(w.config)).toBe("http://127.0.0.1:5555");
      expect(w.asked).toEqual(exits);
    } finally {
      await core.stop();
      w.close();
    }
  });

  it("is asked to exit at the start after a stop when the Binary script was gone already, its core in the background", async () => {
    const w = await world(named);
    rmSync(w.left);
    // the stand-in for the core holds the streams for a moment after the script
    const bin = script(
      `if [ -e "${w.left}" ]; then echo "pinboard: ${w.state} is served by the core at ${w.origin} (pid 7, version 1.2.3)" >&2; exit 1; fi\n` +
        `echo "listening http://127.0.0.1:5555"; sleep 2 &`,
    );
    const core = new CoreServer(spawnIt, terminate);
    try {
      await core.url({ ...w.config, binary: bin });
      const child = core["running"]!.child;
      await vi.waitFor(() => expect(child.exitCode).toBe(0));
      await core.stop();
      writeFileSync(w.left, "");
      expect(await core.url({ ...w.config, binary: bin })).toBe("http://127.0.0.1:5555");
      expect(w.asked).toEqual(exits);
    } finally {
      await core.stop();
      w.close();
    }
  });

  it("gets no core started in its place when the plugin stops during the request", async () => {
    let release = () => {};
    const w = await world(named, undefined, 202, new Promise((resolve) => (release = resolve)));
    const spawned = vi.fn(spawnIt);
    const core = new CoreServer(spawned, terminate);
    try {
      const url = core.url(w.config);
      url.catch(() => {});
      await vi.waitFor(() => expect(w.asked).toEqual(exits));
      await core.stop();
      release();
      await expect(url).rejects.toThrow(/is served by the core at/);
      expect(existsSync(w.left)).toBe(false);
      expect(spawned).toHaveBeenCalledTimes(1);
    } finally {
      await core.stop();
      w.close();
    }
  });
});

describe("stopChild", () => {
  it("stops a grouped core on Windows through terminate, which has no process groups to signal", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null }) as unknown as ChildProcessWithoutNullStreams;
    const stop = vi.fn(async () => {});
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    try {
      await stopChild(child, true, stop, "SIGTERM", "win32");
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
    expect(stop).toHaveBeenCalledWith(child, "SIGTERM");
  });

  it("stops a grouped core elsewhere with what it started, by its process group", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & echo $!; wait"], { stdio: "pipe", detached: true }) as ChildProcessWithoutNullStreams;
    const inner = Number(await new Promise<string>((resolve) => child.stdout.once("data", (d) => resolve(String(d)))));
    const stop = vi.fn(async () => {});
    const exited = new Promise((resolve) => child.once("exit", resolve));
    await stopChild(child, true, stop);
    await exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(stop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(inner, 0)).toThrow());
  });

  it("stops any other core through terminate", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null }) as unknown as ChildProcessWithoutNullStreams;
    const stop = vi.fn(async () => {});
    await stopChild(child, false, stop, "SIGKILL");
    expect(stop).toHaveBeenCalledWith(child, "SIGKILL");
  });
});
