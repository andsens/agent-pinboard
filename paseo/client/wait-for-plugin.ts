/**
 * The daemon starts plugins after the app shows its screens, and on the first start on a machine it installs the
 * plugin first, which takes a while.
 */
export const PLUGIN_START_TIMEOUT_MS = 120_000;
export const PLUGIN_RETRY_MS = 500;

/**
 * What Paseo 0.18.0 answers while the plugin server or the daemon connection is not up yet. Errors from the plugin
 * server itself, such as a store that can't be opened, are real failures.
 */
const NOT_UP_YET = [
  /\bPlugin is not available\b/,
  /\bPlugin service is unavailable\b/,
  /\bPlugin \S+ did not initialize\b/,
  /\bTransport not connected\b/,
];

export function pluginNotUpYet(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return NOT_UP_YET.some((pattern) => pattern.test(message));
}

export interface WaitOptions {
  timeoutMs?: number;
  retryMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitForPlugin<T>(call: () => Promise<T>, options: WaitOptions = {}): Promise<T> {
  const { timeoutMs = PLUGIN_START_TIMEOUT_MS, retryMs = PLUGIN_RETRY_MS, now = Date.now, sleep = sleepFor } = options;
  const deadline = now() + timeoutMs;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (!pluginNotUpYet(error)) throw error;
      if (now() + retryMs > deadline) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`The Pinboard plugin did not start within ${Math.round(timeoutMs / 1000)} s: ${reason}`);
      }
      await sleep(retryMs);
    }
  }
}
