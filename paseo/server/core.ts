import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

/** How long the core may take to print its `listening` line. */
const START_TIMEOUT_MS = 20_000;
/** How much of the stderr of the core an error message carries. */
const STDERR_TAIL = 2_000;

export interface ServeConfig {
  /** The agent-pinboard binary: a path, or a name on PATH; empty for the default. */
  binary: string;
  /** `--state`; empty for the default of the core. */
  state: string;
}

export type Spawn = (command: string, args: string[]) => ChildProcessWithoutNullStreams;
export type Terminate = (child: ChildProcessWithoutNullStreams) => Promise<void>;

/** The arguments of `agent-pinboard serve` for a configuration (contract section 7). */
export function serveArgs(config: ServeConfig): string[] {
  const state = config.state.trim();
  return ["serve", ...(state ? ["--state", state] : [])];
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
 * One `agent-pinboard serve` process, started on first use and shared by everything in the plugin. A change of binary
 * or state directory restarts it; an exit clears it, so the next use starts a new one. `stop` ends it.
 */
export class CoreServer {
  private running: Running | null = null;

  constructor(
    private readonly spawn: Spawn,
    private readonly terminate: Terminate,
    private readonly log: (message: string) => void = () => {},
    private readonly defaultBinary = "agent-pinboard",
    private readonly timeoutMs = START_TIMEOUT_MS,
  ) {}

  async url(config: ServeConfig): Promise<string> {
    const key = JSON.stringify([config.binary.trim() || this.defaultBinary, config.state.trim()]);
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
    const binary = config.binary.trim() || this.defaultBinary;
    const args = serveArgs(config);
    const child = this.spawn(binary, args);
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });
    const failure = (what: string) => {
      const detail = stderr.trim();
      return new Error(`${binary} ${args.join(" ")}: ${what}${detail ? `: ${detail}` : ""}`);
    };

    const running: Running = {
      key,
      child,
      url: new Promise<string>((resolve, reject) => {
        const lines = createInterface({ input: child.stdout });
        const timer = setTimeout(() => {
          reject(failure(`no "listening" line within ${this.timeoutMs} ms`));
          void this.terminate(child);
        }, this.timeoutMs);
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
