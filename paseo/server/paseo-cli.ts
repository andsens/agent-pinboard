import { dirname, join } from "node:path";
import { expandHome } from "./state";

/** Where to look for the paseo CLI. */
export interface PaseoCliSources {
  /** The Paseo CLI setting (a leading `~` is the home directory). */
  setting: string;
  /** `server/default-paseo.ts`: `paseo`, a name on the PATH of the daemon. */
  fallback: string;
  /** `PASEO_CLI` of the daemon environment: the CLI of the Paseo app the daemon runs from, which the app sets. */
  env: string | undefined;
  /** The script the plugin process runs from, inside the Paseo app (`process.argv[1]`). */
  script: string | undefined;
  /** Whether a path is an executable file. */
  executable(path: string): boolean;
}

/** The CLI inside a Paseo app tree, relative to a folder above the plugin process script. */
const BESIDE_APP = join("packages", "cli", "bin", "paseo");

/**
 * The paseo CLI to run: the setting when set; else the one the Paseo app names in `PASEO_CLI`; else the CLI in the
 * app tree the plugin process runs from (`<app>/packages/cli/bin/paseo`, found by walking up from the script); else
 * the fallback (`paseo` on the PATH).
 */
export function findPaseoCli(sources: PaseoCliSources): string {
  const setting = expandHome(sources.setting.trim());
  if (setting) return setting;
  const env = sources.env?.trim();
  if (env && sources.executable(env)) return env;
  if (sources.script) {
    let dir = dirname(sources.script);
    for (;;) {
      const candidate = join(dir, BESIDE_APP);
      if (sources.executable(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return sources.fallback;
}

/**
 * Exponential backoff for a call that keeps failing: the first failure waits `firstMs`, each further one twice as
 * long, up to `maxMs`; a success resets it.
 */
export class Backoff {
  private failures = 0;
  private until = 0;

  constructor(
    private readonly firstMs = 5_000,
    private readonly maxMs = 300_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Milliseconds left before the next try, 0 when a try may go now. */
  wait(): number {
    return Math.max(0, this.until - this.now());
  }

  /** Records a failure and returns the delay before the next try. */
  fail(): number {
    const delay = Math.min(this.maxMs, this.firstMs * 2 ** this.failures);
    this.failures++;
    this.until = this.now() + delay;
    return delay;
  }

  succeed(): void {
    this.failures = 0;
    this.until = 0;
  }
}
