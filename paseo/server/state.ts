import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

/** A path with a leading `~` or `~/` as the home directory; no shell expands it for a setting. */
export function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/**
 * The state directory of the boards when the State setting is empty: `paseo` in the state directory of pinboard,
 * where the core of earlier versions kept them, found the way stateDir in main.go finds that one. Throws without
 * the variable the system goes by.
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

/** The state directory of a State setting. */
export const stateOf = (setting: string) => expandHome(setting.trim()) || stateHome();
