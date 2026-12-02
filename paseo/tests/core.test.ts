import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CoreServer, type Launch, baseOf, extraListenAddrs, launchOf, listenAddr, listeningUrl, mcpUrl, publicBase, serveArgs } from "../server/core";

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
  const path = join(dir, "agent-pinboard");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("serve arguments and URLs", () => {
  it("listens on the fixed port, and passes --state only when set", () => {
    expect(serveArgs({ binary: "", state: "" })).toEqual(["serve", "--listen", "127.0.0.1:48790"]);
    expect(serveArgs({ binary: "", state: " /s " })).toEqual(["serve", "--listen", "127.0.0.1:48790", "--state", "/s"]);
    expect(serveArgs({ binary: "", state: "/s", checkout: "/src/pb", port: "9001" })).toEqual([
      "serve",
      "--listen",
      "127.0.0.1:9001",
      "--state",
      "/s",
      "--dev",
      "web",
    ]);
  });
  it("listens on the extra addresses too, and passes the public URL", () => {
    expect(serveArgs({ binary: "", state: "", listen: " 169.254.1.2 ", publicUrl: " http://169.254.1.2:48790/ " })).toEqual([
      "serve",
      "--listen",
      "127.0.0.1:48790",
      "--listen",
      "169.254.1.2:48790",
      "--public-url",
      "http://169.254.1.2:48790/",
    ]);
  });
  it("reads the Extra addresses setting", () => {
    expect(extraListenAddrs(undefined, "")).toEqual([]);
    expect(extraListenAddrs("  ", "")).toEqual([]);
    expect(extraListenAddrs("10.0.0.5, 10.0.0.6:9000 [fd00::1] [fd00::2]:7", "9001")).toEqual([
      "10.0.0.5:9001",
      "10.0.0.6:9000",
      "[fd00::1]:9001",
      "[fd00::2]:7",
    ]);
  });
  it("gives the public base for what the user opens", () => {
    expect(publicBase("http://127.0.0.1:48790/", "")).toBe("http://127.0.0.1:48790/");
    expect(publicBase("http://127.0.0.1:48790/", " http://169.254.1.2:48790 ")).toBe("http://169.254.1.2:48790/");
  });
  it("passes the view of a bundled core with --web, unless a checkout runs", () => {
    expect(serveArgs({ binary: "/p/cores/linux-amd64/agent-pinboard", state: "", port: "9001", web: "/p/web" })).toEqual([
      "serve",
      "--listen",
      "127.0.0.1:9001",
      "--web",
      "/p/web",
    ]);
    expect(serveArgs({ binary: "", state: "", port: "9001", web: "/p/web", checkout: "/src/pb" })).toEqual([
      "serve",
      "--listen",
      "127.0.0.1:9001",
      "--dev",
      "web",
    ]);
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
    expect(launchOf({ binary: "", state: "" }, "/nix/pb", "/tmp/pb")).toEqual({ command: "/nix/pb", args: ["serve", "--listen", "127.0.0.1:48790"], group: false });
    expect(launchOf({ binary: "/b/pb", state: "" }, "/nix/pb", "/tmp/pb")).toEqual({
      command: "/b/pb",
      args: ["serve", "--listen", "127.0.0.1:48790"],
      group: false,
    });
    expect(launchOf({ binary: "/b/pb", state: "", checkout: "/src/pb" }, "/nix/pb", "/tmp/pb")).toEqual({
      command: "/b/pb",
      args: ["serve", "--listen", "127.0.0.1:48790", "--dev", "web"],
      cwd: "/src/pb",
      group: true,
    });
    expect(launchOf({ binary: "", state: "", checkout: "/src/pb" }, "/nix/pb", "/tmp/pb")).toEqual({
      command: "nix",
      args: ["develop", "/src/pb", "--command", "sh", "-c", 'go build -o "$0" . && exec "$0" "$@"', "/tmp/pb", "serve", "--listen", "127.0.0.1:48790", "--dev", "web"],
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
    const core = new CoreServer(spawnIt, terminate, () => {}, "agent-pinboard", "agent-pinboard-dev", 300);
    await expect(core.url({ binary: script(`echo hello; exec sleep 30`), state: "" })).rejects.toThrow(/unexpected first line "hello"/);
    await expect(core.url({ binary: script(`echo "no state dir" >&2; exit 3`), state: "" })).rejects.toThrow(/exited \(3\).*no state dir/);
    await expect(core.url({ binary: "/nonexistent/agent-pinboard", state: "" })).rejects.toThrow(/ENOENT/);
    await expect(core.url({ binary: script(`exec sleep 30`), state: "" })).rejects.toThrow(/no "listening" line within 300 ms/);
    await expect(
      core.url({ binary: script(`echo "agent-pinboard: 127.0.0.1:48790 is taken (address already in use)" >&2; exit 1`), state: "" }),
    ).rejects.toThrow(/address already in use.*set another Port in the agent-pinboard settings/);
    await core.stop();
  });

  it("restarts the core when the port changes", async () => {
    const bin = script(`echo "listening http://$3"; exec sleep 30`);
    const core = new CoreServer(spawnIt, terminate);
    expect(await core.url({ binary: bin, state: "" })).toBe("http://127.0.0.1:48790");
    expect(await core.url({ binary: bin, state: "", port: "9123" })).toBe("http://127.0.0.1:9123");
    await core.stop();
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
