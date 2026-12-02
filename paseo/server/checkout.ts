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
 * the ID `agent-pinboard`. A Git install counts too: Paseo records the managed folder as a directory source. Paseo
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

/**
 * The checkout a dev plugin runs from: the parent directory of the agent-pinboard plugin (see `pinboardPlugins`) that
 * holds the Go module of the core. A Git install that Paseo manages (under `<home>/plugins/`) is no checkout: a dev
 * plugin there came from a branch instead of a release tag. Throws when there is none or more than one; the Checkout
 * setting names it then.
 */
export async function findCheckout(home: string = paseoHome(), read: ReadText = readText): Promise<string> {
  const managed = join(resolve(home), "plugins") + sep;
  const found: string[] = [];
  let fromBranch = false;
  for (const plugin of await pinboardPlugins(home, read)) {
    if (plugin.startsWith(managed)) {
      fromBranch = true;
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
  if (found.length === 1) return found[0]!;
  if (found.length === 0) {
    const hint = fromBranch ? ". A Git install needs a release tag: paseo plugin update <id> --ref release-<version>" : "";
    throw new Error(`no agent-pinboard checkout among the plugins installed from a directory; set Checkout${hint}`);
  }
  throw new Error(`several agent-pinboard checkouts are installed (${found.join(", ")}); set Checkout`);
}

/** The folder of the core for a platform in a release bundle, `cores/<os>-<arch>/`, as Go names both; else null. */
export function coreFile(platform: string = process.platform, arch: string = process.arch): string | null {
  const os = ({ linux: "linux", darwin: "darwin", win32: "windows" } as Record<string, string>)[platform];
  const goarch = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[arch];
  if (!os || !goarch) return null;
  return join("cores", `${os}-${goarch}`, os === "windows" ? "agent-pinboard.exe" : "agent-pinboard");
}

/** A core a release bundles with the plugin: the binary for this platform and the built view beside it. */
export interface Bundled {
  binary: string;
  web: string;
}

/**
 * The core a release bundles in the folder of this plugin (see `pinboardPlugins`), for this platform. Null when no
 * such plugin has a core for it; throws when several do, as the Binary setting has to choose then.
 */
export async function findBundle(
  file: string | null = coreFile(),
  home: string = paseoHome(),
  read: ReadText = readText,
  isFile: (path: string) => boolean = () => false,
): Promise<Bundled | null> {
  if (!file) return null;
  const found = (await pinboardPlugins(home, read)).filter((plugin) => isFile(join(plugin, file)));
  if (found.length > 1) throw new Error(`several agent-pinboard plugins with a core are installed (${found.join(", ")}); set Binary`);
  const plugin = found[0];
  return plugin ? { binary: join(plugin, file), web: join(plugin, "web") } : null;
}
