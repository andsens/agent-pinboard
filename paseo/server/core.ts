import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { createInterface } from "node:readline";

/** How long the core may take to print its `listening` line. */
const START_TIMEOUT_MS = 20_000;
/** The same for a dev core, which first builds the core (in `nix develop` on its first run). */
const DEV_START_TIMEOUT_MS = 300_000;
/** How much of the stderr of the core an error message carries. */
const STDERR_TAIL = 2_000;
/**
 * The port the core listens on when the Port setting is empty. Fixed, since an agent gets the MCP URL once, when it
 * opens: the URL has to stay valid across restarts of the core, also with a new state directory.
 */
export const DEFAULT_PORT = 48790;
/** How long a core at the Core URL setting gets to answer the health request. */
const HEALTH_TIMEOUT_MS = 2_000;

export interface ServeConfig {
  /** The pinboard binary: a path (a leading `~` is the home directory), or a name on PATH; empty for the default. */
  binary: string;
  /** `--state` (a leading `~` is the home directory); empty for `stateHome`. */
  state: string;
  /**
   * A Pinboard checkout to build and run a dev core from, for the dev plugin (a leading `~` is the home directory);
   * empty or left out for the plugin core.
   */
  checkout?: string;
  /**
   * The Port setting. Empty: `DEFAULT_PORT`. `0`: a free port, which the core keeps from one start to the next
   * through `core.json` in the state directory (contract section 6).
   */
  port?: string;
}

/** A path with a leading `~` or `~/` as the home directory; no shell expands it for a setting or a variable. */
export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/**
 * The state directory of the core this plugin starts when the State setting is empty: `paseo` in the state directory
 * of pinboard, found the way stateDir in main.go finds that one and stateHome in claude-code/hooks/core.ts its
 * `claude-code`, from the same variables. Throws without the variable the system goes by.
 */
export function stateHome(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "win32") {
    if (!env.LOCALAPPDATA) throw new Error("Pinboard: no state directory: LOCALAPPDATA is not set");
    return win32.join(env.LOCALAPPDATA, "pinboard", "paseo");
  }
  const xdg = platform === "darwin" ? undefined : env.XDG_STATE_HOME;
  if (xdg) return posix.join(xdg, "pinboard", "paseo");
  if (!env.HOME) throw new Error("Pinboard: no state directory: HOME is not set");
  return posix.join(env.HOME, platform === "darwin" ? "Library/Application Support" : ".local/state", "pinboard", "paseo");
}

/** The `--listen` address of a Port setting; throws on a value that is no port. */
export function listenAddr(port: string | undefined): string {
  const text = port?.trim() ?? "";
  const n = text === "" ? DEFAULT_PORT : /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(n >= 0 && n <= 65535)) throw new Error(`Pinboard settings: Port ${JSON.stringify(text)} is no port (0 to 65535)`);
  return `127.0.0.1:${n}`;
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

/**
 * Stops a core. One in a process group of its own goes by the group, so what it started goes too. Windows has no
 * process groups to signal: there, and for any other core, `terminate` stops it.
 */
export async function stopChild(
  child: ChildProcessWithoutNullStreams,
  group: boolean,
  terminate: Terminate,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!group || !child.pid || platform === "win32") return terminate(child);
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    // already gone
  }
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
  }
}

/** The arguments of `pinboard serve` for a configuration (contract section 6). */
export function serveArgs(config: ServeConfig): string[] {
  const state = expandHome(config.state.trim()) || stateHome();
  return ["serve", "--listen", listenAddr(config.port), "--state", state];
}

/**
 * How to start the core of a configuration. Without a checkout: the binary (`defaultBinary` when the setting is
 * empty) with `serve`. With one: in the checkout, the Binary setting with `serve` when it is set, else the
 * core built from the checkout to `devBinary` inside `nix develop` (which brings Go), then started the same
 * way.
 */
export function launchOf(config: ServeConfig, defaultBinary: string, devBinary: string): Launch {
  const args = serveArgs(config);
  const checkout = expandHome(config.checkout?.trim() ?? "");
  const binary = expandHome(config.binary.trim());
  if (!checkout) return { command: binary || defaultBinary, args, group: false };
  if (binary) return { command: binary, args, cwd: checkout, group: true };
  return {
    command: "nix",
    args: ["develop", checkout, "--command", "sh", "-c", 'go build -o "$0" . && exec "$0" "$@"', devBinary, ...args],
    cwd: checkout,
    group: true,
  };
}

/** The URL of a `listening <url>` line (contract section 6), else null. */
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
 * Throws unless a pinboard core answers at `base`: `GET api/health` gives 200 with the name `pinboard` (contract
 * section 6).
 */
export async function checkCore(base: string, timeoutMs = HEALTH_TIMEOUT_MS): Promise<void> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const health = await fetch(new URL("api/health", base), { signal: abort.signal })
    .then(async (res) => (res.status === 200 ? ((await res.json()) as { name?: unknown } | null) : null))
    .catch(() => null)
    .finally(() => clearTimeout(timer));
  if (health?.name !== "pinboard") throw new Error(`Core URL ${base} is no pinboard core`);
}

/** The MCP URL of the core for one agent (contract section 5). */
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
 * One `pinboard serve` process, started on first use and shared by everything in the plugin. A change of binary,
 * state directory or addresses restarts it; an exit clears it, so the next use starts a new one. `stop` ends it and
 * waits until it is gone: the next core of the state directory needs the lock the old one holds.
 */
export class CoreServer {
  private running: Running | null = null;

  constructor(
    private readonly spawn: Spawn,
    private readonly terminate: Terminate,
    private readonly log: (message: string) => void = () => {},
    private readonly defaultBinary = "pinboard",
    private readonly devBinary = "pinboard-dev",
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
      const gone = new Promise<void>((resolve) => running.child.once("close", () => resolve()));
      await this.terminate(running.child);
      await gone;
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
      let hint = "";
      if (/address already in use/i.test(detail)) {
        hint = ". Another program holds the port: stop it, or set another Port in the Pinboard settings";
      } else if (/is served by the core at|is locked by another core/.test(detail)) {
        hint =
          ". Another core serves the state directory: the plugin is enabled under its other ID as well (pinboard and " +
          "pinboard-dev), or a core was started by hand. Disable that plugin or stop that core";
      }
      return new Error(`${launch.command} ${launch.args.join(" ")}: ${what}${detail ? `: ${detail}` : ""}${hint}`);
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
      this.log(`pinboard serve exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
      if (this.running === running) this.running = null;
    });
    return running;
  }
}
