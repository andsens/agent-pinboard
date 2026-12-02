import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** The Go module of the core, which marks the root of an agent-pinboard checkout. */
const MODULE = "module github.com/andsens/agent-pinboard";

/** The home of the Paseo daemon, as Paseo resolves it: `$PASEO_HOME`, else `~/.paseo`. */
export function paseoHome(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PASEO_HOME ?? "~/.paseo";
  if (raw === "~") return homedir();
  return resolve(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
}

type ReadText = (path: string) => Promise<string>;
const readText: ReadText = (path) => readFile(path, "utf8");

/**
 * The folders of the enabled plugins in the daemon config that are installed from a directory and whose manifest has
 * the ID `agent-pinboard`. A Git install counts too, as Paseo records the managed folder as a directory source. Paseo
 * tells a plugin neither the directory nor the ID it runs under, so this is how it finds itself.
 */
async function pinboardPlugins(home: string, read: ReadText): Promise<string[]> {
  const config = JSON.parse(await read(join(home, "config.json"))) as { plugins?: Record<string, unknown> };
  const found: string[] = [];
  for (const raw of Object.values(config.plugins ?? {})) {
    const entry = raw as { source?: unknown; path?: unknown; enabled?: unknown } | null;
    if (!entry || entry.source !== "directory" || typeof entry.path !== "string" || entry.enabled === false) continue;
    try {
      const manifest = JSON.parse(await read(join(entry.path, "paseo-plugin.json"))) as { id?: unknown };
      if (manifest.id === "agent-pinboard") found.push(resolve(entry.path));
    } catch {
      // gone, or no plugin
    }
  }
  return found;
}

/** Where a plugin that is no package runs from: a checkout, or a Git install that Paseo manages. */
export type Source = { checkout: string } | { git: string };

/**
 * Where this plugin runs from, when it is no package: the parent directory of the agent-pinboard plugin (see
 * `pinboardPlugins`) that holds the Go module of the core, else a Git install that Paseo manages (under
 * `<home>/plugins/`), from the stable branch or a release tag. A checkout wins, so a checkout never downloads a core.
 * Throws when there is neither, or more than one checkout; the Checkout setting names it then.
 */
export async function findSource(home: string = paseoHome(), read: ReadText = readText): Promise<Source> {
  const managed = join(resolve(home), "plugins") + sep;
  const found: string[] = [];
  let git: string | null = null;
  for (const plugin of await pinboardPlugins(home, read)) {
    if (plugin.startsWith(managed)) {
      git ??= plugin;
      continue;
    }
    const root = dirname(plugin);
    try {
      const mod = await read(join(root, "go.mod"));
      if (mod.split("\n").some((line) => line.trim() === MODULE)) found.push(root);
    } catch {
      // not a checkout (a Nix store copy has no go.mod beside it)
    }
  }
  if (found.length === 1) return { checkout: found[0]! };
  if (found.length > 1) throw new Error(`several agent-pinboard checkouts are installed (${found.join(", ")}); set Checkout`);
  if (git) return { git };
  throw new Error("no agent-pinboard checkout among the plugins installed from a directory; set Checkout");
}
