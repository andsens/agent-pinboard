import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve as resolvePath, win32 } from "node:path";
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
/** How long a core gets to answer a request that asks what it is, or asks it to exit. */
const HEALTH_TIMEOUT_MS = 2_000;
/** How long a core that was told to stop gets to exit before it is killed. */
const STOP_TIMEOUT_MS = 5_000;
/** How long a failed start stands for the uses that follow, each of which would start a core that fails the same way. */
const FAILURE_MS = 10_000;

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
/** Sends a core the signal, without waiting for the exit. */
export type Terminate = (child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) => Promise<void>;

/**
 * Signals a core. One in a process group of its own goes by the group, so what it started goes too. Windows has no
 * process groups to signal: there, and for any other core, `terminate` does it.
 */
export async function stopChild(
  child: ChildProcessWithoutNullStreams,
  group: boolean,
  terminate: Terminate,
  signal: NodeJS.Signals = "SIGTERM",
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (!group || !child.pid || platform === "win32") return terminate(child, signal);
  try {
    process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

/** The state directory of a configuration. */
const stateOf = (config: ServeConfig) => expandHome(config.state.trim()) || stateHome();

/** The arguments of `pinboard serve` for a configuration (contract section 6). */
export function serveArgs(config: ServeConfig): string[] {
  return ["serve", "--listen", listenAddr(config.port), "--state", stateOf(config)];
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

/** The status and the JSON body of an answer within `timeoutMs`; null without one. */
async function ask(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<{ status: number; body: Record<string, unknown> | null } | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: abort.signal });
    const body: unknown = await res.json().catch(() => null);
    return { status: res.status, body: typeof body === "object" ? (body as Record<string, unknown> | null) : null };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Throws unless a pinboard core answers at `base`: `GET api/health` gives 200 with the name `pinboard` (contract
 * section 6).
 */
export async function checkCore(base: string, timeoutMs = HEALTH_TIMEOUT_MS): Promise<void> {
  const health = await ask(new URL("api/health", base), {}, timeoutMs);
  if (health?.status !== 200 || health.body?.name !== "pinboard") throw new Error(`Core URL ${base} is no pinboard core`);
}

/**
 * Asks the core that serves the state directory to exit: the one `core.json` there names, once its health carries
 * the ID of the file, and by that ID, so that no other program is told to exit (contract section 6). True when the
 * core took the request.
 */
export async function exitCoreOf(state: string): Promise<boolean> {
  let file: { url?: unknown; id?: unknown } | null;
  try {
    file = JSON.parse(await readFile(join(state, "core.json"), "utf8")) as typeof file;
  } catch {
    return false;
  }
  const { url, id } = file ?? {};
  if (typeof url !== "string" || typeof id !== "string" || id === "") return false;
  const health = await ask(`${url}/api/health`);
  if (health?.status !== 200 || health.body?.name !== "pinboard" || health.body.id !== id) return false;
  const exit = await ask(`${url}/api/exit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id }),
  });
  return exit?.status === 202;
}

/**
 * Whether a core from before the lock and `core.json` answers at `origin`: its health is a bare 204 and it lists
 * boards.
 */
async function oldCoreAt(origin: string): Promise<boolean> {
  if ((await ask(`${origin}/api/health`))?.status !== 204) return false;
  const boards = await ask(`${origin}/api/boards`);
  return boards?.status === 200 && Array.isArray(boards.body?.boards);
}

/** The command that ends the program listening on a TCP port: for PowerShell on Windows, for a shell elsewhere. */
export function stopListener(port: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return `Stop-Process -Id (Get-NetTCPConnection -LocalPort ${port} -State Listen).OwningProcess`;
  return platform === "linux" ? `fuser -k -TERM ${port}/tcp` : `lsof -ti tcp:${port} -s tcp:LISTEN | xargs kill`;
}

/**
 * A command line of words, each quoted where the shell would split or expand it: for PowerShell on Windows, which
 * runs a quoted command behind `&`, for a POSIX shell elsewhere.
 */
export function commandLine(words: string[], platform: NodeJS.Platform = process.platform): string {
  const windows = platform === "win32";
  const quoted = words.map((word) =>
    (windows ? /^[\w@%+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(word) ? word : `'${word.replace(/'/g, windows ? "''" : "'\\''")}'`,
  );
  return (windows && quoted[0] !== words[0] ? "& " : "") + quoted.join(" ");
}

/** The MCP URL of the core for one agent (contract section 5). */
export function mcpUrl(base: string, agentId: string): string {
  const url = new URL("mcp", base);
  url.searchParams.set("agent", agentId);
  return url.toString();
}

interface Running {
  key: string;
  /** The state directory, as the core resolves it. */
  state: string;
  /** Set by `stop`: what the start says from then on is no failure to keep. */
  stopped?: boolean;
  /** The process of the latest start, and whether its streams closed. */
  child: ChildProcessWithoutNullStreams;
  closed: boolean;
  url: Promise<string>;
}

/**
 * One `pinboard serve` process, started on first use and shared by everything in the plugin. A change of binary,
 * state directory or addresses restarts it; an exit clears it, so the next use starts a new one. `stop` ends it and
 * waits until its process is gone, for `STOP_TIMEOUT_MS` at most: the next core of the state directory needs the
 * lock the old one holds.
 *
 * A start that finds a core on the state directory asks that core to exit and starts once more, when the core can be
 * a leftover of this plugin: at the first start (the daemon before was killed and its core lives on) and at the
 * next start on a state directory whose core this plugin stopped (a Binary that is a script leaves the core behind,
 * when the script is stopped and when it ended by itself). At any other start the core belongs to another plugin
 * that runs, or to whoever started it by hand, and stays.
 *
 * A failed start stands for `failureMs`: a use within that time fails with the same error and starts nothing. A
 * change of what the core starts with, and a stop, drop it.
 */
export class CoreServer {
  private running: Running | null = null;
  private first = true;
  /** The state directories whose core this plugin stopped, until the next start there. */
  private readonly stopped = new Set<string>();
  private failed: { key: string; error: Error; until: number } | null = null;

  constructor(
    private readonly spawn: Spawn,
    private readonly terminate: Terminate,
    private readonly log: (message: string) => void = () => {},
    private readonly defaultBinary = "pinboard",
    private readonly devBinary = "pinboard-dev",
    private readonly timeoutMs?: number,
    private readonly stopMs = STOP_TIMEOUT_MS,
    private readonly failureMs = FAILURE_MS,
  ) {}

  async url(config: ServeConfig): Promise<string> {
    const key = JSON.stringify([
      config.binary.trim() || this.defaultBinary,
      config.state.trim(),
      config.checkout?.trim() ?? "",
      serveArgs(config),
    ]);
    if (this.running && this.running.key !== key) await this.stop();
    if (this.failed && (this.failed.key !== key || Date.now() >= this.failed.until)) this.failed = null;
    if (this.failed) throw this.failed.error;
    if (!this.running) this.running = this.start(key, config);
    return this.running.url;
  }

  async stop(): Promise<void> {
    const running = this.running;
    this.running = null;
    this.failed = null;
    if (!running) return;
    running.stopped = true;
    const child = running.child;
    // also behind a script that is gone already: its core may live on
    this.stopped.add(running.state);
    if (child.exitCode !== null || child.signalCode !== null) return;
    // `exit`: the streams of a core behind a script stay open after the script is gone, and `close` never comes
    let timer: NodeJS.Timeout | undefined;
    const gone = new Promise<boolean>((resolve) => {
      child.once("exit", () => resolve(true));
      timer = setTimeout(() => resolve(false), this.stopMs);
    });
    await this.terminate(child, "SIGTERM").catch(() => {});
    if (!(await gone)) {
      this.log(`pinboard serve did not exit within ${this.stopMs} ms: killing it`);
      await this.terminate(child, "SIGKILL").catch(() => {});
    }
    clearTimeout(timer);
  }

  private start(key: string, config: ServeConfig): Running {
    const launch = launchOf(config, this.defaultBinary, this.devBinary);
    const timeoutMs = this.timeoutMs ?? (config.checkout?.trim() ? DEV_START_TIMEOUT_MS : START_TIMEOUT_MS);
    // as the core resolves it
    const state = resolvePath(launch.cwd ?? "", stateOf(config));
    let takeOver = this.first || this.stopped.has(state);
    this.first = false;
    this.stopped.delete(state);
    const running = { key, state, closed: false } as Running;
    const clear = () => {
      if (this.running === running) this.running = null;
    };
    // the core this start runs, for the hint: a path as it is found from here, a name on PATH as it is
    const built = launch.group && !config.binary.trim() ? this.devBinary : launch.command;
    const binary = /[\\/]/.test(built) ? resolvePath(launch.cwd ?? "", built) : built;
    let stderr = "";
    const failure = async (what: string) => {
      const detail = stderr.trim();
      let hint = "";
      if (/address already in use/i.test(detail)) {
        const addr = listenAddr(config.port);
        const port = addr.split(":")[1]!;
        hint = (await oldCoreAt(`http://${addr}`))
          ? `. A core of an earlier version still runs on port ${port}, with the boards of earlier sessions; Paseo ` +
            "has a core of its own now. The old one may belong to a Paseo or a Claude Code session with an older " +
            "pinboard plugin, which starts it again: update or close that first, then stop the core with: " +
            stopListener(port)
          : ". Another program holds the port: stop it, or set another Port in the Pinboard settings";
      } else if (/is served by the core at|is locked by another core/.test(detail)) {
        hint =
          ". Another core serves the state directory: the plugin is enabled under its other ID as well (pinboard and " +
          "pinboard-dev), another Paseo daemon runs it, or a core was started by hand or left behind. Disable that " +
          `plugin, or stop that core with: ${commandLine([binary, "stop", "--state", state])}`;
      }
      return new Error(`${launch.command} ${launch.args.join(" ")}: ${what}${detail ? `: ${detail}` : ""}${hint}`);
    };

    const serve = (): Promise<string> => {
      const child = this.spawn(launch);
      running.child = child;
      running.closed = false;
      stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL);
      });
      const url = new Promise<string>((resolve, reject) => {
        const fail = (what: string) => void failure(what).then(reject);
        const lines = createInterface({ input: child.stdout });
        const timer = setTimeout(() => {
          fail(`no "listening" line within ${timeoutMs} ms`);
          void this.terminate(child, "SIGTERM");
        }, timeoutMs);
        lines.once("line", (line) => {
          clearTimeout(timer);
          const url = listeningUrl(line);
          if (url) {
            this.log(`serving ${url}`);
            takeOver = false;
            resolve(url);
          } else {
            fail(`unexpected first line ${JSON.stringify(line)}`);
            void this.terminate(child, "SIGTERM");
          }
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          fail(error.message);
        });
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          fail(`exited (${signal ?? code}) before it was listening`);
        });
      });
      child.once("close", (code, signal) => {
        this.log(`pinboard serve exited (${signal ?? code})${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
        if (running.child !== child) return;
        running.closed = true;
        // while a second start may follow, the failed one stays in place for it
        if (!takeOver) clear();
      });
      return url;
    };

    running.url = serve()
      .catch(async (error: Error) => {
        const again = takeOver && /is served by the core at/.test(stderr) && (await exitCoreOf(state));
        takeOver = false;
        if (again && this.running === running) {
          this.log(`asked the core left on ${state} to exit; starting once more`);
          return serve();
        }
        if (running.closed) clear();
        throw error;
      })
      .catch((error: Error) => {
        if (!running.stopped) this.failed = { key, error, until: Date.now() + this.failureMs };
        throw error;
      });
    running.url.catch(() => {});
    return running;
  }
}
