import type { EngineInterface } from 'claude-code'

import type { Storage } from './board/src/index'

// Where the boards of Claude Code are kept, and what has to hold before the store opens there: the directory
// belongs to the sessions of one configuration directory, and no core of an earlier version writes to it.

/**
 * The state directory: `claude-code` in the state directory of pinboard, where the core of earlier versions kept
 * the boards of Claude Code, found from the same variables. `sysname` is the word of uname.
 */
export async function stateHome($: EngineInterface, sysname: string): Promise<string> {
  if (sysname === 'Windows_NT') {
    const local = await $.env.get('LOCALAPPDATA')
    if (!local) throw new Error('LOCALAPPDATA is not set')
    return `${local.replace(/[\\/]+$/, '')}\\pinboard\\claude-code`.replace(/\//g, '\\')
  }
  const home = await $.env.get('HOME')
  const xdg = sysname === 'Darwin' ? undefined : await $.env.get('XDG_STATE_HOME')
  if (!xdg && !home) throw new Error('HOME is not set')
  const base = xdg || `${home}/${sysname === 'Darwin' ? 'Library/Application Support' : '.local/state'}`
  return `${base}/pinboard/claude-code`.replace(/\/+/g, '/')
}

/**
 * The configuration directory this Claude Code runs under: `CLAUDE_CONFIG_DIR`, or `.claude` in the home
 * directory, with links resolved, so that two spellings of one directory compare equal.
 */
export async function configDir($: EngineInterface, sysname: string): Promise<string> {
  const windows = sysname === 'Windows_NT'
  const set = (await $.env.get('CLAUDE_CONFIG_DIR'))?.trim()
  const home = windows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')
  if (!set && !home) throw new Error(`${windows ? 'USERPROFILE' : 'HOME'} is not set`)
  const dir = set || `${home}${windows ? '\\' : '/'}.claude`
  // The directory of a session that runs is there, so it resolves. One spelling that did not would compare
  // unequal to the resolved one another session wrote, and refuse the boards for no reason: fail here instead.
  let real: string | undefined
  try {
    real = (await $.fs.stat(dir, { resolve: true })).realPath
  } catch (err) {
    throw new Error(`the Claude Code configuration directory ${dir} can't be looked up: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!real) throw new Error(`the Claude Code configuration directory ${dir} resolves to nothing`)
  return real
}

/**
 * Why the boards stay closed for as long as this session runs: nothing the plugin waits for changes it. The
 * session then gets no tools and no instructions, since every call would be refused.
 */
export class Closed extends Error {}

/** The file in the state directory that names the configuration directory its sessions run under. */
export const CONFIG_FILE = 'config-dir'

/**
 * Makes the state directory that of one configuration directory. Conditional writes hold between the sessions of
 * one configuration directory only; a session under another one would overwrite boards without either noticing.
 * The first session writes its directory into `config-dir`, only while that file is absent; every session
 * compares. Throws `Closed`, naming both, when the state directory belongs to another one.
 */
export async function claimState(storage: Storage, state: string, sep: string, config: string): Promise<void> {
  const path = `${state}${sep}${CONFIG_FILE}`
  let held = (await storage.read(path))?.text
  if (held === undefined) {
    // of two sessions that start at once, one writes; the other reads what it wrote
    if ((await storage.write(path, config, { ifVersion: 0 })).ok) return
    held = (await storage.read(path))?.text
  }
  if (held === config) return
  throw new Closed(
    `the boards in ${state} belong to the Claude Code configuration directory ${held ?? '(unreadable)'}, and this session runs under ${config}. ` +
      `Sessions of two configuration directories can't share boards. Run this session under the other one, or remove ${path} once no session of the other one runs`,
  )
}

/** How long a core has to answer: `$.http.fetch` itself waits 30 s on a program that accepts and stays silent. */
export const PROBE_MS = 2000
/** How long a core that took the exit gets to stop answering, and how long it is left alone after that to finish writing. */
const EXIT_MS = 4000
const EXIT_POLL_MS = 100
const EXIT_GRACE_MS = 3500

/** What a program on an address said: its answer, that nothing listens there, or nothing within `PROBE_MS`. */
type Asked = { status: number; text: string } | 'refused' | 'silent'

async function ask($: EngineInterface, url: string, init?: Parameters<EngineInterface['http']['fetch']>[1]): Promise<Asked> {
  const stop = new AbortController()
  try {
    return await Promise.race([
      $.http.fetch(url, init).catch((): Asked => 'refused'),
      $.clock.sleep(PROBE_MS, { signal: stop.signal }).then((): Asked => 'silent'),
    ])
  } catch {
    return 'refused'
  } finally {
    stop.abort()
  }
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined

const json = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * What tells one `core.json` from the next: the version of the file, 0 while there is none. A core writes the
 * file anew at every start, so a stamp that changed since the boards opened means a core started beside them.
 */
export async function coreStamp($: EngineInterface, state: string, sep: string): Promise<number> {
  try {
    const stat = (await $.fs.stat(`${state}${sep}core.json`)) as { version?: number }
    return stat.version ?? 0
  } catch {
    return 0
  }
}

/**
 * The update path from 0.3.0, where the plugin started a core on the state directory. Such a core may still run
 * after the update, and a session that still runs the code of 0.3.0 starts one again when it finds none. It writes
 * the boards back from memory, with no condition, so the store must not be open beside it. The core that
 * `core.json` names is asked to exit when it answers with the ID of the file, waited for until nothing listens
 * there, and left alone a while longer. A file that names no core, a closed port and another program on the port
 * are no core. A program that gives no answer in time may be the core: it is asked again within the bound, and
 * while it stays silent the boards stay closed. Gives a line for the log when it stopped one and null when there
 * was none; throws while one may still run. `core.json`, `core.log` and `lock` stay. Remove this once no 0.3.0
 * install is left to update.
 */
export async function stopLeftoverCore($: EngineInterface, state: string, sep: string): Promise<string | null> {
  let file: unknown
  try {
    file = json(await $.fs.read(`${state}${sep}core.json`))
  } catch {
    return null
  }
  const url = field(file, 'url')
  const id = field(file, 'id')
  if (typeof url !== 'string' || typeof id !== 'string' || id === '') return null
  const base = url.replace(/\/+$/, '')
  // The core of the file as it is now: its health when it answers with the ID of the file, `gone` when nothing
  // listens or another program answers, `silent` when the answer does not come in time.
  const probe = async (): Promise<{ version?: string } | 'gone' | 'silent'> => {
    const res = await ask($, `${base}/api/health`)
    if (res === 'silent') return 'silent'
    if (res === 'refused' || res.status !== 200) return 'gone'
    const health = json(res.text)
    if (field(health, 'name') !== 'pinboard' || field(health, 'id') !== id) return 'gone'
    const version = field(health, 'version')
    return typeof version === 'string' ? { version } : {}
  }
  const still = (how: string) =>
    new Error(
      `the Pinboard core of an earlier version at ${base} still runs on ${state} and ${how}. The boards stay closed until it is gone: close the sessions that still run the earlier plugin, end that process, then wait for the next try`,
    )
  const until = (await $.clock.now()) + EXIT_MS
  const within = async () => (await $.clock.now()) < until

  let core = await probe()
  while (core === 'silent') {
    if (!(await within())) throw still('gives no answer')
    await $.clock.sleep(EXIT_POLL_MS)
    core = await probe()
  }
  if (core === 'gone') return null
  const version = core.version
  await ask($, `${base}/api/exit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, ...(version !== undefined ? { version } : {}) }),
  })
  while ((await probe()) !== 'gone') {
    if (!(await within())) throw still('did not stop when asked')
    await $.clock.sleep(EXIT_POLL_MS)
  }
  // it stops listening at once, and still answers requests in flight and writes for up to three seconds
  await $.clock.sleep(EXIT_GRACE_MS)
  return `stopped the Pinboard core${version !== undefined ? ` ${version}` : ''} at ${base}, left from an earlier version on ${state}`
}
