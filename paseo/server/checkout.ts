import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
 * The checkout a dev plugin runs from: among the plugins of the daemon config that are installed from a directory and
 * enabled, the one whose manifest has the ID `agent-pinboard` and whose parent directory holds the Go module of the
 * core. Paseo tells a plugin neither its directory nor its ID, so this is how it finds itself. Throws when there is
 * none or more than one; the Checkout setting names it then.
 */
export async function findCheckout(home: string = paseoHome(), read: ReadText = readText): Promise<string> {
  const config = JSON.parse(await read(join(home, "config.json"))) as { plugins?: Record<string, unknown> };
  const found: string[] = [];
  for (const raw of Object.values(config.plugins ?? {})) {
    const entry = raw as { source?: unknown; path?: unknown; enabled?: unknown } | null;
    if (!entry || entry.source !== "directory" || typeof entry.path !== "string" || entry.enabled === false) continue;
    try {
      const manifest = JSON.parse(await read(join(entry.path, "paseo-plugin.json"))) as { id?: unknown };
      if (manifest.id !== "agent-pinboard") continue;
      const root = dirname(resolve(entry.path));
      const mod = await read(join(root, "go.mod"));
      if (mod.split("\n").some((line) => line.trim() === MODULE)) found.push(root);
    } catch {
      // not a checkout (a Nix store copy has no go.mod beside it), or gone
    }
  }
  if (found.length === 1) return found[0]!;
  if (found.length === 0) throw new Error("no agent-pinboard checkout among the plugins installed from a directory; set Checkout");
  throw new Error(`several agent-pinboard checkouts are installed (${found.join(", ")}); set Checkout`);
}
