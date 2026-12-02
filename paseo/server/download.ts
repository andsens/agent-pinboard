import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, normalize, sep } from "node:path";
import { gunzipSync } from "node:zlib";

/** Where the GitHub releases of agent-pinboard keep their assets, `<base>/<tag>/<asset>`. */
export const RELEASES_URL = "https://github.com/andsens/pinboard/releases/download";

/**
 * The base URL of the release assets: `RELEASES_URL`, or `$AGENT_PINBOARD_RELEASES_URL` when set, which serves tests
 * with fake releases.
 */
export function releasesUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.AGENT_PINBOARD_RELEASES_URL?.trim() || RELEASES_URL).replace(/\/+$/, "");
}

/** The platform as Go names it, `<os>-<arch>`, for the platforms a release builds a core for; else null. */
export function goPlatform(platform: string = process.platform, arch: string = process.arch): string | null {
  const os = ({ linux: "linux", darwin: "darwin", win32: "windows" } as Record<string, string>)[platform];
  const goarch = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[arch];
  return os && goarch ? `${os}-${goarch}` : null;
}

/** The release asset of the core for a platform (scripts/bundle-plugins.sh). */
export const assetName = (goPlatform: string) => `agent-pinboard-${goPlatform}.tar.gz`;

/**
 * The cache directory of the user: `$XDG_CACHE_HOME`, else `~/Library/Caches` on macOS, `%LOCALAPPDATA%` on Windows,
 * `~/.cache` elsewhere.
 */
export function cacheHome(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  if (env.XDG_CACHE_HOME?.trim()) return env.XDG_CACHE_HOME;
  if (platform === "darwin") return join(homedir(), "Library", "Caches");
  if (platform === "win32") return env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
  return join(homedir(), ".cache");
}

/** A downloaded core: the binary and the built view beside it, laid out as in the Nix package. */
export interface Downloaded {
  binary: string;
  web: string;
}

/** The files of a core in its folder: `bin/agent-pinboard[.exe]` and `share/agent-pinboard/web/`. */
export function coreFiles(dir: string, goPlatform: string): Downloaded {
  const exe = goPlatform.startsWith("windows-") ? "agent-pinboard.exe" : "agent-pinboard";
  return { binary: join(dir, "bin", exe), web: join(dir, "share", "agent-pinboard", "web") };
}

/** The SHA-256 of an asset in a `SHA256SUMS` file (the output of sha256sum); throws when it isn't listed. */
export function checksumOf(sums: string, asset: string): string {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim());
    if (match && match[2] === asset) return match[1]!.toLowerCase();
  }
  throw new Error(`SHA256SUMS lists no ${asset}`);
}

/**
 * The files of an uncompressed ustar archive, unpacked into `dir`: regular files and directories, with their mode.
 * Throws on an entry that would land outside `dir`; links and other entries are left out.
 */
export async function untar(archive: Buffer, dir: string): Promise<void> {
  const text = (start: number, length: number) => {
    const field = archive.subarray(start, start + length);
    const end = field.indexOf(0);
    return field.subarray(0, end < 0 ? length : end).toString("utf8");
  };
  const octal = (start: number, length: number) => parseInt(text(start, length).trim() || "0", 8);
  let offset = 0;
  while (offset + 512 <= archive.length) {
    if (archive.subarray(offset, offset + 512).every((byte) => byte === 0)) break;
    const prefix = text(offset + 345, 155);
    const name = prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100);
    const mode = octal(offset + 100, 8);
    const size = octal(offset + 124, 12);
    const type = text(offset + 156, 1) || "0";
    const body = offset + 512;
    offset = body + Math.ceil(size / 512) * 512;
    const rel = normalize(name);
    if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
      throw new Error(`the archive holds ${JSON.stringify(name)}, outside its folder`);
    }
    const path = join(dir, rel);
    if (type === "5") {
      await mkdir(path, { recursive: true });
    } else if (type === "0") {
      if (body + size > archive.length) throw new Error(`the archive ends inside ${JSON.stringify(name)}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, archive.subarray(body, body + size));
      await chmod(path, mode & 0o777);
    }
  }
}

const exists = async (path: string) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

export interface DownloadOptions {
  /** The tag of the release, `v<version>`. */
  version: string;
  /** The platform, `<os>-<arch>` as Go names it. */
  goPlatform: string;
  /** The base URL of the release assets (`releasesUrl`). */
  base: string;
  /** The cache directory (`cacheHome`); the core lands in `<cache>/agent-pinboard/cores/<version>/<os>-<arch>/`. */
  cache: string;
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

/**
 * The core of a release for a platform, from the cache, else downloaded from the release: `SHA256SUMS` and the asset
 * of the platform, checked against its sum and unpacked into the cache. A folder in the cache is complete, as the
 * unpacked files only move there once all are written.
 */
export async function downloadCore(options: DownloadOptions): Promise<Downloaded> {
  const { version, goPlatform, base, cache, fetch: get = fetch, log = () => {} } = options;
  const dir = join(cache, "agent-pinboard", "cores", version, goPlatform);
  const files = coreFiles(dir, goPlatform);
  if (await exists(files.binary)) return files;

  const asset = assetName(goPlatform);
  const fetchBytes = async (name: string) => {
    const url = `${base}/${encodeURIComponent(version)}/${name}`;
    const res = await get(url);
    if (!res.ok) throw new Error(`downloading ${url}: ${res.status} ${res.statusText}`.trim());
    return Buffer.from(await res.arrayBuffer());
  };
  log(`downloading the core of ${version} for ${goPlatform} from ${base}`);
  const sum = checksumOf((await fetchBytes("SHA256SUMS")).toString("utf8"), asset);
  const archive = await fetchBytes(asset);
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== sum) throw new Error(`${asset} of ${version} has the SHA-256 ${actual}; SHA256SUMS says ${sum}`);

  const temp = `${dir}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await untar(gunzipSync(archive), temp);
    const unpacked = coreFiles(temp, goPlatform);
    if (!(await exists(unpacked.binary))) throw new Error(`${asset} of ${version} holds no core at ${files.binary.slice(dir.length + 1)}`);
    await chmod(unpacked.binary, 0o755);
    await mkdir(dirname(dir), { recursive: true });
    try {
      await rename(temp, dir);
    } catch (error) {
      // another download got there first
      if (!(await exists(files.binary))) throw error;
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  log(`core of ${version} in ${dir}`);
  return files;
}
