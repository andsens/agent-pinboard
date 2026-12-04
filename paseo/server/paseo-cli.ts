import { dirname, join } from "node:path";
import { expandHome } from "./state";

export interface PaseoCliSources {
  setting: string;
  fallback: string;
  env: string | undefined;
  /** `process.argv[1]`, which lies inside the Paseo app. */
  script: string | undefined;
  executable(path: string): boolean;
}

const BESIDE_APP = join("packages", "cli", "bin", "paseo");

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

export class Backoff {
  private failures = 0;
  private until = 0;

  constructor(
    private readonly firstMs = 5_000,
    private readonly maxMs = 300_000,
    private readonly now: () => number = Date.now,
  ) {}

  wait(): number {
    return Math.max(0, this.until - this.now());
  }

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
