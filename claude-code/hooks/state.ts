import type { EngineInterface } from 'claude-code'

import type { Storage } from './board/src/index'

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

/** Links resolved, so that two spellings of one directory compare equal. */
export async function configDir($: EngineInterface, sysname: string): Promise<string> {
  const windows = sysname === 'Windows_NT'
  const set = (await $.env.get('CLAUDE_CONFIG_DIR'))?.trim()
  const home = windows ? await $.env.get('USERPROFILE') : await $.env.get('HOME')
  if (!set && !home) throw new Error(`${windows ? 'USERPROFILE' : 'HOME'} is not set`)
  const dir = set || `${home}${windows ? '\\' : '/'}.claude`
  // The directory of a running session exists, so it resolves. A spelling that did not would compare unequal to the
  // one another session wrote and refuse the boards for no reason.
  let real: string | undefined
  try {
    real = (await $.fs.stat(dir, { resolve: true })).realPath
  } catch (err) {
    throw new Error(`the Claude Code configuration directory ${dir} can't be looked up: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!real) throw new Error(`the Claude Code configuration directory ${dir} resolves to nothing`)
  return real
}

/** A reason that lasts as long as the session: nothing the plugin waits for changes it. */
export class Closed extends Error {}

export const CONFIG_FILE = 'config-dir'

/**
 * Conditional writes hold only between the sessions of one configuration directory: a session under another one
 * would overwrite boards without either noticing.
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

/** `$.http.fetch` itself waits 30 s on a program that accepts and stays silent. */
export const PROBE_MS = 2000
const EXIT_MS = 4000
const EXIT_POLL_MS = 100
const EXIT_GRACE_MS = 3500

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

export async function coreStamp($: EngineInterface, state: string, sep: string): Promise<number> {
  try {
    const stat = (await $.fs.stat(`${state}${sep}core.json`)) as { version?: number }
    return stat.version ?? 0
  } catch {
    return 0
  }
}

/**
 * For the update from 0.3.0: the core of that version writes the boards back from memory with no condition, so the
 * store must not open beside it. A program that gives no answer in time may be the core. Gives a line for the log
 * when it stopped one, null when there was none, and throws while one may still run.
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
