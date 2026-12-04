import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

/** No shell expands `~` in a setting. */
export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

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

export const stateOf = (setting: string) => expandHome(setting.trim()) || stateHome();
