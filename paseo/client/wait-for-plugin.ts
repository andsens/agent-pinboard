/**
 * How long a surface waits for the plugin server to come up before it shows the error. On a
 * fresh Paseo start the daemon prepares and starts plugin processes after the app shows its
 * screens; the first start on a machine installs the plugin first, which takes a while.
 */
export const PLUGIN_START_TIMEOUT_MS = 120_000;
/** The pause between two tries while the plugin server is not up yet. */
export const PLUGIN_RETRY_MS = 500;

/**
 * Errors of Paseo 0.18.0 that mean the plugin server or the daemon connection is not up yet, so a
 * later try can succeed: the daemon answers "Plugin is not available: <id>" until the plugin
 * process runs, "did not initialize" while it starts, and the app client "Transport not
 * connected" until it reaches the daemon. Errors from the plugin server itself (the core binary
 * missing, exiting, or printing no `listening` line in time) are real failures.
 */
const NOT_UP_YET = [
  /\bPlugin is not available\b/,
  /\bPlugin service is unavailable\b/,
  /\bPlugin \S+ did not initialize\b/,
  /\bTransport not connected\b/,
];

/** True for an error that means the plugin server is not up yet. */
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

/**
 * Calls the plugin server, trying again while it is not up yet. A real failure rejects at once
 * with its own error; a plugin server still not up after the timeout rejects with the last reason.
 */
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
        throw new Error(`The agent-pinboard plugin did not start within ${Math.round(timeoutMs / 1000)} s: ${reason}`);
      }
      await sleep(retryMs);
    }
  }
}
