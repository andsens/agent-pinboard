import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** How long the core may take to print its `listening` line. */
const START_TIMEOUT_MS = 20_000;
/** The same for a dev core, which first builds the core (in `nix develop` on its first run) and the view. */
const DEV_START_TIMEOUT_MS = 300_000;
/** How much of the stderr of the core an error message carries. */
const STDERR_TAIL = 2_000;
/**
 * The port the core listens on when the Port setting is empty. Fixed, so the MCP URL agents got stays valid across
 * restarts of the core, plugin reloads and the switch between agent-pinboard and agent-pinboard-dev (both use it).
 */
export const DEFAULT_PORT = 48790;

export interface ServeConfig {
  /** The agent-pinboard binary: a path, or a name on PATH; empty for the default. */
  binary: string;
  /** `--state`; empty for the default of the core. */
  state: string;
  /**
   * An agent-pinboard checkout to run a dev core from (`serve --dev <checkout>/web`), for the dev plugin; empty or
   * left out for the plugin core.
   */
  checkout?: string;
  /** The Port setting: empty for `DEFAULT_PORT`, `0` for a free port the core picks. */
  port?: string;
  /** The Extra addresses setting: hosts, or host:port, separated by spaces or commas, for more `--listen`s. */
  listen?: string;
  /** The Public URL setting: `--public-url`; empty for none. */
  publicUrl?: string;
  /** `--web`, the built view: set for a core a release bundles, which has the view beside it; else left out. */
  web?: string;
}

/** The `--listen` address of a Port setting; throws on a value that is no port. */
export function listenAddr(port: string | undefined): string {
  const text = port?.trim() ?? "";
  if (text === "") return `127.0.0.1:${DEFAULT_PORT}`;
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(n >= 0 && n <= 65535)) throw new Error(`agent-pinboard settings: Port ${JSON.stringify(text)} is no port (0 to 65535)`);
  return `127.0.0.1:${n}`;
}

/**
 * The further `--listen` addresses of an Extra addresses setting: each a host, which gets the port of the Port
 * setting, or a host:port. An IPv6 address goes in brackets.
 */
export function extraListenAddrs(listen: string | undefined, port: string | undefined): string[] {
  const portOf = listenAddr(port).slice("127.0.0.1:".length);
  return (listen ?? "")
    .split(/[\s,]+/)
    .filter((addr) => addr !== "")
    .map((addr) => (/^(\[[^\]]*\]|[^:]*):\d+$/.test(addr) ? addr : `${addr}:${portOf}`));
}

/** How to start a core: the command, its arguments, where, and whether in a process group of its own. */
export interface Launch {
  command: string;
  args: string[];
  cwd?: string;
  /** In a process group of its own, so stopping it stops what it started too (nix develop, the built core). */
  group: boolean;
}

export type Spawn = (launch: Launch) => ChildProcessWithoutNullStreams;
export type Terminate = (child: ChildProcessWithoutNullStreams) => Promise<void>;

/** The arguments of `agent-pinboard serve` for a configuration (contract section 7). A checkout wins over `web`. */
export function serveArgs(config: ServeConfig): string[] {
  const state = config.state.trim();
  const checkout = config.checkout?.trim();
  const publicUrl = config.publicUrl?.trim();
  const web = config.web?.trim();
  return [
    "serve",
    "--listen",
    listenAddr(config.port),
    ...extraListenAddrs(config.listen, config.port).flatMap((addr) => ["--listen", addr]),
    ...(publicUrl ? ["--public-url", publicUrl] : []),
    ...(state ? ["--state", state] : []),
    ...(checkout ? ["--dev", "web"] : web ? ["--web", web] : []),
  ];
}

/**
 * How to start the core of a configuration. Without a checkout: the binary (`defaultBinary` when the setting is
 * empty) with `serve`. With one: in the checkout, the Binary setting with `serve --dev web` when it is set, else the
 * core built from the checkout to `devBinary` inside `nix develop` (which brings Go and Node), then started the same
 * way.
 */
export function launchOf(config: ServeConfig, defaultBinary: string, devBinary: string): Launch {
  const args = serveArgs(config);
  const checkout = config.checkout?.trim();
  const binary = config.binary.trim();
  if (!checkout) return { command: binary || defaultBinary, args, group: false };
  if (binary) return { command: binary, args, cwd: checkout, group: true };
  return {
    command: "nix",
    args: ["develop", checkout, "--command", "sh", "-c", 'go build -o "$0" . && exec "$0" "$@"', devBinary, ...args],
    cwd: checkout,
    group: true,
  };
}

/** The URL of a `listening <url>` line (contract section 7), else null. */
export function listeningUrl(line: string): string | null {
  const match = /^listening (https?:\/\/\S+)\s*$/.exec(line);
  return match ? match[1]! : null;
}

/** A core URL as a base that relative paths resolve against: query and hash dropped, a trailing slash added. */
export function baseOf(url: string): string {
  const u = new URL(url.trim());
  u.search = "";
  u.hash = "";
  if (!u.pathname.endsWith("/")) u.pathname += "/";
  return u.toString();
}

/**
 * The base URL of the core for what the user opens (Open in browser, the frame of a free-form pin): the Public URL
 * setting when set, else `base`.
 */
export function publicBase(base: string, publicUrl: string | undefined): string {
  return publicUrl?.trim() ? baseOf(publicUrl) : base;
}

/** The MCP URL of the core for one agent (contract section 6). */
export function mcpUrl(base: string, agentId: string): string {
  const url = new URL("mcp", base);
  url.searchParams.set("agent", agentId);
  return url.toString();
}

interface Running {
  key: string;
  child: ChildProcessWithoutNullStreams;
  url: Promise<string>;
}

/**
 * One `agent-pinboard serve` process, started on first use and shared by everything in the plugin. A change of binary,
 * state directory or addresses restarts it; an exit clears it, so the next use starts a new one. `stop` ends it.
 */
export class CoreServer {
  private running: Running | null = null;

  constructor(
    private readonly spawn: Spawn,
    private readonly terminate: Terminate,
    private readonly log: (message: string) => void = () => {},
    private readonly defaultBinary = "agent-pinboard",
    private readonly devBinary = "agent-pinboard-dev",
    private readonly timeoutMs?: number,
  ) {}

  async url(config: ServeConfig): Promise<string> {
    const key = JSON.stringify([
      config.binary.trim() || this.defaultBinary,
      config.state.trim(),
      config.checkout?.trim() ?? "",
      serveArgs(config),
    ]);
    if (this.running && this.running.key !== key) await this.stop();
    if (!this.running) this.running = this.start(key, config);
    return this.running.url;
  }

  async stop(): Promise<void> {
    const running = this.running;
    this.running = null;
    if (running && running.child.exitCode === null && running.child.signalCode === null) {
      await this.terminate(running.child);
    }
  }

  private start(key: string, config: ServeConfig): Running {
    const launch = launchOf(config, this.defaultBinary, this.devBinary);
    const timeoutMs = this.timeoutMs ?? (config.checkout?.trim() ? DEV_START_TIMEOUT_MS : START_TIMEOUT_MS);
    const child = this.spawn(launch);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    const failure = (what: string) => {
      const detail = stderr.trim();
      const taken = /address already in use/i.test(detail)
        ? ". Another program holds the port: stop it, or set another Port in the agent-pinboard settings"
        : "";
      return new Error(`${launch.command} ${launch.args.join(" ")}: ${what}${detail ? `: ${detail}` : ""}${taken}`);
    };

    const running: Running = {
      key,
      child,
      url: new Promise<string>((resolve, reject) => {
        const lines = createInterface({ input: child.stdout });
        const timer = setTimeout(() => {
          reject(failure(`no "listening" line within ${timeoutMs} ms`));
          void this.terminate(child);
        }, timeoutMs);
        lines.once("line", (line) => {
          clearTimeout(timer);
          const url = listeningUrl(line);
          if (url) {
            this.log(`serving ${url}`);
            resolve(url);
          } else {
            reject(failure(`unexpected first line ${JSON.stringify(line)}`));
            void this.terminate(child);
          }
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(failure(error.message));
        });
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          reject(failure(`exited (${signal ?? code}) before it was listening`));
        });
      }),
    };
    running.url.catch(() => {});
    child.once("close", (code, signal) => {
      this.log(`agent-pinboard serve exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
      if (this.running === running) this.running = null;
    });
    return running;
  }
}
