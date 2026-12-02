import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CoreServer, type Launch, baseOf, checkCore, launchOf, listenAddr, listeningUrl, mcpUrl, serveArgs, stateHome, stopChild } from "../server/core";

const spawnIt = ({ command, args }: Launch) => spawn(command, args, { stdio: "pipe" }) as ChildProcessWithoutNullStreams;
const terminate = async (child: ChildProcessWithoutNullStreams) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.kill("SIGTERM");
  });
};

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
    await expect(
      core.url({ binary: script(`echo "pinboard: 127.0.0.1:9001 is taken (address already in use)" >&2; exit 1`), state: "" }),
    ).rejects.toThrow(/address already in use.*set another Port in the Pinboard settings/);
    for (const line of ["/s is served by the core at http://127.0.0.1:9001 (pid 7, version 1.2.3)", "/s is locked by another core, which doesn't answer"]) {
      await expect(core.url({ binary: script(`echo "pinboard: ${line}" >&2; exit 1`), state: "" })).rejects.toThrow(
        /\/s is .* Another core serves the state directory: .*pinboard-dev.*started by hand/,
      );
    }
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
    // as terminateProcess of the SDK: the signal, without waiting for the exit
    const core = new CoreServer(spawnIt, async (child) => void child.kill("SIGTERM"));
    await core.url({ binary: bin, state: "" });
    const child = core["running"]!.child;
    await core.stop();
    expect(child.signalCode).toBe("SIGTERM");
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

describe("stopChild", () => {
  it("stops a grouped core on Windows through terminate, which has no process groups to signal", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null }) as unknown as ChildProcessWithoutNullStreams;
    const stop = vi.fn(async () => {});
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    try {
      await stopChild(child, true, stop, "win32");
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
    expect(stop).toHaveBeenCalledWith(child);
  });

  it("stops a grouped core elsewhere with what it started, by its process group", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & echo $!; wait"], { stdio: "pipe", detached: true }) as ChildProcessWithoutNullStreams;
    const inner = Number(await new Promise<string>((resolve) => child.stdout.once("data", (d) => resolve(String(d)))));
    const stop = vi.fn(async () => {});
    await stopChild(child, true, stop);
    expect(child.signalCode).toBe("SIGTERM");
    expect(stop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(() => process.kill(inner, 0)).toThrow());
  });

  it("stops any other core through terminate", async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null }) as unknown as ChildProcessWithoutNullStreams;
    const stop = vi.fn(async () => {});
    await stopChild(child, false, stop);
    expect(stop).toHaveBeenCalledWith(child);
  });
});
