import type { EngineInterface } from 'claude-code'

// Finds the core to start, and downloads the core of a release: the counterpart of paseo/server/download.ts, ported,
// since the plugin installs claude-desktop/ alone and its module runs without Node. The two share the cache, so one
// download serves both plugins.

/** Where the GitHub releases of Pinboard keep their assets, `<base>/<tag>/<asset>`. */
export const RELEASES_URL = 'https://github.com/andsens/pinboard/releases/download'

/** A platform a release builds a core for, as Go names it. */
export type Platform = { os: string; arch: string; exe: string }

/** The platform as a release names it (`<os>-<arch>`), from the words of uname; undefined for one it lacks. */
export function platform(sysname: string, machine: string): Platform | undefined {
  const os = ({ Linux: 'linux', Darwin: 'darwin', Windows_NT: 'windows' } as Record<string, string>)[sysname]
  const arch = (
    { x86_64: 'amd64', amd64: 'amd64', AMD64: 'amd64', arm64: 'arm64', aarch64: 'arm64', ARM64: 'arm64' } as Record<
      string,
      string
    >
  )[machine]
  if (os === undefined || arch === undefined) return undefined
  return { os, arch, exe: os === 'windows' ? '.exe' : '' }
}

/** The release asset of the core for a platform (scripts/bundle-plugins.sh). */
export const assetName = (p: Platform) => `pinboard-${p.os}-${p.arch}.tar.gz`

/** The SHA-256 of an asset in a `SHA256SUMS` file (the output of sha256sum); throws when it isn't listed. */
export function checksumOf(sums: string, asset: string): string {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/i.exec(line.trim())
    if (match && match[2] === asset) return match[1]!.toLowerCase()
  }
  throw new Error(`SHA256SUMS lists no ${asset}`)
}

/**
 * The release this copy of the plugin belongs to, as its tag `v<version>`, or null. The release workflow writes the
 * version into plugin.json in the commit the stable branch points at, which the marketplace installs; in a checkout
 * of main and in the Nix package plugin.json carries none.
 */
export async function releaseTag($: EngineInterface): Promise<string | null> {
  try {
    const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)) as { version?: unknown }
    return typeof manifest.version === 'string' && manifest.version !== '' ? `v${manifest.version}` : null
  } catch {
    return null
  }
}

/**
 * The base URL of the release assets: `RELEASES_URL`, or `$PINBOARD_RELEASES_URL` when set, which serves tests with
 * fake releases.
 */
export async function releasesUrl($: EngineInterface): Promise<string> {
  return ((await $.env.get('PINBOARD_RELEASES_URL'))?.trim() || RELEASES_URL).replace(/\/+$/, '')
}

/**
 * The cache directory of the user, as the Paseo plugin finds it: `$XDG_CACHE_HOME`, else `~/Library/Caches` on
 * macOS, `%LOCALAPPDATA%` on Windows, `~/.cache` elsewhere.
 */
export async function cacheHome($: EngineInterface, os: string): Promise<string> {
  const xdg = (await $.env.get('XDG_CACHE_HOME'))?.trim()
  if (xdg) return xdg
  if (os === 'windows') {
    const local = (await $.env.get('LOCALAPPDATA'))?.trim()
    if (local) return local
    const profile = (await $.env.get('USERPROFILE'))?.trim()
    if (profile) return `${profile}\\AppData\\Local`
    throw new Error('neither LOCALAPPDATA nor USERPROFILE is set')
  }
  const home = (await $.env.get('HOME'))?.trim()
  if (!home) throw new Error('HOME is not set')
  return os === 'darwin' ? `${home}/Library/Caches` : `${home}/.cache`
}

/** The core of a release in the cache: `<cache>/pinboard/cores/<tag>/<os>-<arch>/bin/pinboard[.exe]`. */
export function cachedCore(cache: string, tag: string, p: Platform): { dir: string; binary: string } {
  const sep = p.os === 'windows' ? '\\' : '/'
  const dir = [cache, 'pinboard', 'cores', tag, `${p.os}-${p.arch}`].join(sep)
  return { dir, binary: [dir, 'bin', `pinboard${p.exe}`].join(sep) }
}

// base64 by atob and btoa, the globals the engine declares
const fromBase64 = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(text)
}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

/** The body of a response as bytes; a reply that isn't ok throws. */
async function fetchBytes($: EngineInterface, url: string): Promise<Uint8Array> {
  const feed = $.http.stream(url, { timeoutMs: 300_000 }, { as: 'bytes' })
  const pieces: Uint8Array[] = []
  for await (const piece of feed) {
    if (piece.base64 !== undefined) pieces.push(fromBase64(piece.base64))
    else pieces.push(new TextEncoder().encode(piece.text))
  }
  const res = await feed.result
  if (!res.ok) throw new Error(`downloading ${url}: ${res.status}`)
  const body = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of pieces) {
    body.set(p, at)
    at += p.length
  }
  return body
}

export interface DownloadOptions {
  /** The tag of the release, `v<version>`. */
  tag: string
  platform: Platform
  /** The base URL of the release assets (`releasesUrl`). */
  base: string
  /** The cache directory (`cacheHome`). */
  cache: string
}

/**
 * The core of a release for a platform, from the cache, else downloaded from the release: `SHA256SUMS` and the asset
 * of the platform, checked against its sum and unpacked with `tar` beside its place in the cache, its binary then
 * moved there in one step, so a binary in the cache is complete. The engine reads and writes at most 4 MiB at a time,
 * which an asset stays under (scripts/bundle-plugins.sh checks) and the core does not, hence `tar`, which Linux,
 * macOS and Windows 10 and later have.
 */
export async function downloadCore($: EngineInterface, options: DownloadOptions): Promise<string> {
  const { tag, platform: p, base, cache } = options
  const { dir, binary } = cachedCore(cache, tag, p)
  if (await $.fs.exists(binary)) return binary

  const asset = assetName(p)
  const url = (name: string) => `${base}/${encodeURIComponent(tag)}/${name}`
  const sum = checksumOf(new TextDecoder().decode(await fetchBytes($, url('SHA256SUMS'))), asset)
  const archive = await fetchBytes($, url(asset))
  const actual = hex(await crypto.subtle.digest('SHA-256', archive))
  if (actual !== sum) throw new Error(`${asset} of ${tag} has the SHA-256 ${actual}; SHA256SUMS says ${sum}`)

  const sep = p.os === 'windows' ? '\\' : '/'
  const temp = `${dir}.tmp-${crypto.randomUUID().slice(0, 8)}`
  const tarball = `${temp}${sep}${asset}`
  const unpacked = [temp, 'bin', `pinboard${p.exe}`].join(sep)
  await $.fs.write(tarball, { base64: toBase64(archive) })
  try {
    const tar = await $.process.run(['tar', '-xzf', tarball, '-C', temp], { timeoutMs: 120_000 })
    if (tar.exitCode !== 0) throw new Error(`tar -xzf ${asset}: ${(tar.stderr || tar.stdout).trim().slice(-200)}`)
    if (!(await $.fs.exists(unpacked))) throw new Error(`${asset} of ${tag} holds no core at bin/pinboard${p.exe}`)
    if (p.os !== 'windows') {
      const chmod = await $.process.run(['chmod', '755', unpacked])
      if (chmod.exitCode !== 0) throw new Error(`chmod 755 ${unpacked}: ${chmod.stderr.trim().slice(-200)}`)
    }
    try {
      await $.fs.rename(unpacked, binary)
    } catch (err) {
      // another download got there first
      if (!(await $.fs.exists(binary))) throw err
    }
  } finally {
    await removeTree($, temp, sep)
  }
  return binary
}

/** Removes a folder and what is in it; what it can't remove stays. */
async function removeTree($: EngineInterface, path: string, sep: string): Promise<void> {
  try {
    for (const entry of await $.fs.list(path)) {
      const child = `${path}${sep}${entry.name}`
      if (entry.kind === 'dir') await removeTree($, child, sep)
      else await $.fs.remove(child).catch(() => {})
    }
    await $.fs.remove(path)
  } catch {
    // gone already, or left for the next download to ignore
  }
}
