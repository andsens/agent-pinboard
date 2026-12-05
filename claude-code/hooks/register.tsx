import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register } from 'claude-code'

import type { Action, Answer, Board, BoardData, BoardView, Draft, Folds, Link, Pin } from '../types'
import { BoardError, Store, callTool, frame, goJSON, instructions, toolDefinitions, unframe } from './board/src/index'
import type { AnswerOut, DirEntry, FileInfo, ReplyInput, Storage } from './board/src/index'

const QUIET_MS = 3000
const RETRY_MS = 30000
// Finding the board of an agent can mean reading every board, so a session without one looks only this often.
const LOOKUP_MS = 5000
const LINGER_MS = 2000
const PLUGIN = 'pinboard'
const PREFIX = `mcp__${PLUGIN}__`
const TITLE_MS = 10000
const NAME_BACKOFF_MIN_MS = 5000
const NAME_BACKOFF_MAX_MS = 300000
const BOARD_NAME_MAX = 60
const TOO_OLD =
  'this Claude Code is too old to keep the boards: Pinboard needs file writes on a condition, which came with 2.1.334. Update Claude Code'

const TOOLS = toolDefinitions(PREFIX)
const RULES = `# Pinboard\n\n${instructions(PREFIX)}`
// tool.call mixes engine fields into the input: only the properties of the schema go to the library.
const PROPS = new Map(TOOLS.map(t => [t.name as string, new Set(Object.keys((t.inputSchema as { properties?: object }).properties ?? {}))]))

const board = atom({ plugin: 'pinboard', key: 'board' } as const, null as BoardView)
// Change the shape tag when the stored value changes shape: the atom then drops what an earlier version stored,
// which outlives a reload.
const boardData = atom({ plugin: 'pinboard', key: 'boardData' } as const, null as BoardData, { shape: 'board-1' })
const folds = atom({ plugin: 'pinboard', key: 'folds' } as const, {} as Folds, { shape: 'folds-1' })
const paneError = atom({ plugin: 'pinboard', key: 'error' } as const, '')
// A reload runs session.start again: the rules go once per session.
const noted = atom({ plugin: 'pinboard', key: 'noted' } as const, [] as string[])

const PANE = 'board'
const PANE_TITLE = 'Pinboard'

type McpContent = { type: string; text?: string }
type Flushed = Pick<AnswerOut, 'pin' | 'revision' | 'file'>[]

// Starts over on a reload: everything is read again from the state directory.
const live = {
  off: false,
  store: undefined as Store | undefined,
  opening: undefined as Promise<Store | undefined> | undefined,
  openAt: 0,
  ground: undefined as { state: string; sep: string; storage: Storage } | undefined,
  closed: '',
  // The board of a delivery whose confirmation failed and is tried again.
  confirm: '',
  failure: '',
  // Changes without a session.start (/clear, a resume).
  sessionId: '',
  boardId: '',
  lookup: true,
  lookupAt: 0,
  busy: false,
  sending: false,
  polling: false,
  retryAt: 0,
  // Nothing is flushed while these wait: a new flush would replace what the board keeps for the unflush.
  unflush: undefined as { board: string; answers: Flushed } | undefined,
  lastQueued: 0,
  queuedChangedAt: 0,
  titleAt: 0,
  nameBackoff: 0,
  // By pin ID: what the user typed in the pane, kept until the answer is sent; dirty marks what the poll has still
  // to save as the draft.
  typed: new Map<string, Partial<Draft>>(),
  dirty: new Set<string>(),
  gone: [] as Pin[],
  touchedAt: 0,
  lingering: false,
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

// The store reads its clock synchronously and the engine clock is async: this gives the last engine reading plus
// the local time since.
const clock = { at: 0, read: 0 }
async function sync($: EngineInterface): Promise<number> {
  clock.at = await $.clock.now()
  clock.read = Date.now()
  return clock.at
}
const time = () => clock.at + (Date.now() - clock.read)

// A conditional write of the engine is in place, so a reader may see a file empty, cut short or mixed: hence the
// frame and the read that repeats until it proves whole.

/** The most one read or write of the engine carries. */
const CALL_MAX = 4 * 1024 * 1024

const WRITE_REPAIRS = 3

const READ_PAUSES = [5, 10, 20, 40, 80, 160]

/** No write takes this long, so a file this old that does not prove whole has no writer still at it. */
const TORN_STALE_MS = 60000

/** The engine gives the errno only at the end of the message. */
const missing = (err: unknown) => / failed: (ENOENT|ENOTDIR)$/.test(err instanceof Error ? err.message : String(err))

const utf8 = new TextEncoder()

/**
 * An engine without conditional writes ignores the condition of a write and reports success, so two sessions
 * would overwrite each other without a word. The manifest of the plugin is always there to stat.
 */
async function versioned($: EngineInterface): Promise<boolean> {
  const stat = await $.fs.stat(`${$.plugin.root}/.claude-plugin/plugin.json`)
  return typeof stat.version === 'number' && stat.version > 0
}

/** Answer files stay unframed, since an agent reads them. */
function fsStorage(
  $: EngineInterface,
  state: string,
  sep: string,
  onAside: (path: string, aside: string) => void = () => {},
): Storage {
  const plain = `${state}${sep}answers${sep}`

  const keep = `${state}${sep}config-dir`
  const torn = `${state}${sep}torn`

  // True when the file is gone from its place, by this session or another: it then reads as missing. False while it
  // is young or dated in the future, since a writer may still be at it, and for `config-dir`, whose loss would drop
  // the guard it is.
  const setAside = async (path: string): Promise<boolean> => {
    if (path === keep || path.startsWith(`${torn}${sep}`)) return false
    let mtimeMs: number
    try {
      mtimeMs = (await $.fs.stat(path)).mtimeMs
    } catch (err) {
      if (missing(err)) return true
      throw err
    }
    const now = await $.clock.now()
    if (now - mtimeMs <= TORN_STALE_MS) return false
    const name = path.startsWith(`${state}${sep}`) ? path.slice(state.length + 1).split(sep).join('-') : path.slice(path.lastIndexOf(sep) + 1)
    const aside = `${torn}${sep}${name}-${Math.floor(now)}`
    try {
      await $.fs.rename(path, aside)
    } catch (err) {
      // another session set it aside first
      if (missing(err)) return true
      throw err
    }
    onAside(path, aside)
    return true
  }

  const version = async (path: string): Promise<number | null> => {
    try {
      const stat = await $.fs.stat(path)
      if (typeof stat.version !== 'number') throw new Error(`${path} has no version: this Claude Code is too old for Pinboard`)
      return stat.version
    } catch (err) {
      if (missing(err)) return null
      throw err
    }
  }

  return {
    async read(path) {
      let why = ''
      for (let n = 0; n <= READ_PAUSES.length; n++) {
        if (n > 0) await $.clock.sleep(READ_PAUSES[n - 1]!)
        const before = await version(path)
        if (before === null) return null
        let data: string
        try {
          data = await $.fs.read(path)
        } catch (err) {
          // removed between the stat and the read: the next stat says so
          if (missing(err)) continue
          throw err
        }
        // The version of a file whose content is still being written may be the old or the new one. A text that
        // proves whole between two stats of one version is the text of that version.
        if ((await version(path)) !== before) {
          why = 'it kept changing'
          continue
        }
        const got = unframe(data)
        if (got.verdict !== 'torn') return { text: got.text, version: before }
        why = data === '' ? 'it is empty' : 'its content is cut short or mixed'
      }
      // a write that was cut off leaves a file this way for good; a young one may still be under its writer
      if (await setAside(path)) return null
      throw new Error(
        `${path} could not be read whole: ${why || 'it came and went'}. ${path === keep ? 'It names the configuration directory the boards belong to and is never set aside: repair or remove it by hand once no session runs' : 'It is set aside once it is a minute old'}`,
      )
    },

    async write(path, text, condition) {
      const data = path.startsWith(plain) ? text : frame(text)
      const bytes = utf8.encode(data).length
      if (bytes > CALL_MAX) throw new Error(`${path} would be ${bytes} bytes, over the ${CALL_MAX} bytes one write of Claude Code takes`)
      let ifVersion = condition.ifVersion
      for (let n = 0; ; n++) {
        try {
          const res: { isSet?: boolean; version: number } | undefined = await $.fs.write(path, data, { ifVersion })
          if (typeof res?.isSet !== 'boolean') throw new Error('this Claude Code has no conditional writes: it is too old for Pinboard')
          return { ok: res.isSet, version: res.version }
        } catch (err) {
          // A write that failed partway may have left the file cut short under a new version. Nobody can read
          // such a file, so nobody wrote on it: it is still for this write to finish, at the version it has now.
          // A file that is whole was not touched, or another session wrote it since. One that holds what this
          // write was writing is this write, landed before the failure: writing it again would make the store run
          // its change a second time. A file that was there and is gone was removed by another session, and
          // writing it back would undo that.
          if (n >= WRITE_REPAIRS || /too old for Pinboard/.test(String(err))) throw err
          const now = await version(path).catch(() => undefined)
          if (now === undefined) throw err
          if (now === null && ifVersion !== 0) return { ok: false, version: 0 }
          if (now !== null && now !== ifVersion) {
            const left = await $.fs.read(path).catch(() => undefined)
            if (left === undefined) throw err
            if (left === data) return { ok: true, version: now }
            if (!path.startsWith(plain) && unframe(left).verdict !== 'torn') return { ok: false, version: now }
          }
          ifVersion = now ?? 0
        }
      }
    },

    async remove(path, condition) {
      try {
        let res: { isDeleted: boolean } | undefined
        if (condition) res = await $.fs.remove(path, { ifVersion: condition.ifVersion })
        else await $.fs.remove(path)
        // without a condition the engine answers nothing once the file is gone
        return res?.isDeleted ?? true
      } catch (err) {
        if (missing(err)) return false
        throw err
      }
    },

    async list(dir) {
      try {
        return (await $.fs.list(dir)).map((e): DirEntry => ({ name: e.name, kind: e.kind }))
      } catch (err) {
        if (missing(err)) return null
        throw err
      }
    },

    async stat(path) {
      try {
        const stat = await $.fs.stat(path)
        return { kind: stat.kind, size: stat.size } satisfies FileInfo
      } catch (err) {
        if (missing(err)) return null
        throw err
      }
    },

    async readBytes(path, range) {
      try {
        let offset = range?.offset ?? 0
        let left = range?.length ?? (await $.fs.stat(path)).size - offset
        const parts: Uint8Array[] = []
        // one call carries at most CALL_MAX bytes; an image may be larger
        while (left > 0) {
          const length = Math.min(left, CALL_MAX)
          const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length })
          const part = (Uint8Array as unknown as { fromBase64(text: string): Uint8Array }).fromBase64(base64)
          parts.push(part)
          // the file ended before the range did
          if (part.length < length) break
          offset += part.length
          left -= part.length
        }
        const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
        let at = 0
        for (const p of parts) {
          out.set(p, at)
          at += p.length
        }
        return out
      } catch (err) {
        if (missing(err)) return null
        throw err
      }
    },

    async copy(from, to) {
      await $.fs.copy(from, to)
    },
  }
}

async function stateHome($: EngineInterface, sysname: string): Promise<string> {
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
async function configDir($: EngineInterface, sysname: string): Promise<string> {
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
class Closed extends Error {}

const CONFIG_FILE = 'config-dir'

/**
 * Conditional writes hold only between the sessions of one configuration directory: a session under another one
 * would overwrite boards without either noticing.
 */
async function claimState(storage: Storage, state: string, sep: string, config: string): Promise<void> {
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

function boardName(title: string): string {
  const line = title.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length <= BOARD_NAME_MAX ? line : `${chars.slice(0, BOARD_NAME_MAX - 1).join('').trimEnd()}…`
}

// The plugin API has no session title: the desktop app serves it over MCP, and a terminal session has none.
async function sessionTitle($: EngineInterface): Promise<string | undefined> {
  try {
    const res = await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
    if (res.isError) return undefined
    const text = (res.content as McpContent[]).find(c => c.type === 'text')?.text ?? ''
    const title = (JSON.parse(text) as { title?: unknown }).title
    return typeof title === 'string' && title.trim() !== '' ? title : undefined
  } catch {
    return undefined
  }
}

async function nameBoard($: EngineInterface, store: Store, data: Board, now: number) {
  if (now < live.titleAt) return
  live.titleAt = now + TITLE_MS
  const title = await sessionTitle($)
  if (title === undefined) return
  const name = boardName(title)
  if (name === (data.name ?? '')) return
  try {
    await store.setName(data.id, name)
    live.nameBackoff = 0
  } catch {
    live.nameBackoff = Math.min(Math.max(live.nameBackoff * 2, NAME_BACKOFF_MIN_MS), NAME_BACKOFF_MAX_MS)
    live.titleAt = now + live.nameBackoff
  }
}

// The open is tried again every RETRY_MS: a reason is told once, until it changes.
function tell($: EngineInterface, text: string) {
  if (text !== live.failure) $.ui.toast(`Pinboard: ${text}`)
  live.failure = text
}

// Quick enough for session.start to await. Throws `Closed` for what lasts as long as the session, any other error
// for what may pass.
async function ground($: EngineInterface): Promise<{ state: string; sep: string; storage: Storage }> {
  if (live.ground) return live.ground
  let found: { state: string; sep: string; config: string }
  try {
    if (!(await versioned($))) throw new Error(TOO_OLD)
    const { sysname } = await $.session.machine()
    const sep = sysname === 'Windows_NT' ? '\\' : '/'
    found = { sep, state: await stateHome($, sysname), config: await configDir($, sysname) }
  } catch (err) {
    throw new Closed(reason(err))
  }
  const { state, sep } = found
  const storage = fsStorage($, state, sep, (path, aside) => {
    // once per file: it is gone from its place after this
    const text = `${path} was left torn by a write that was cut off and is set aside as ${aside}. Nothing deletes it`
    $.ui.toast(`Pinboard: ${text}`)
    update($, paneError, () => text).catch(() => {})
  })
  await claimState(storage, state, sep, found.config)
  live.ground = { state, sep, storage }
  return live.ground
}

async function open($: EngineInterface): Promise<Store | undefined> {
  if (live.store) return live.store
  if (live.closed !== '') return undefined
  if (live.opening) return live.opening
  if ((await sync($)) < live.openAt) return undefined
  live.opening = (async () => {
    try {
      const { state, sep, storage } = await ground($)
      live.store = await Store.open(storage, state, {
        sep,
        clock: time,
        now: () => `${new Date(time()).toISOString().slice(0, 19)}Z`,
        sleep: async ms => {
          await $.clock.sleep(ms)
          await sync($)
        },
        log: line => $.ui.log(line, { to: 'debug' }),
        // a change made here may have created or moved the board
        onChange: () => {
          live.lookup = true
        },
      })
      live.failure = ''
      return live.store
    } catch (err) {
      tell($, reason(err).slice(0, 500))
      if (err instanceof Closed) live.closed = reason(err)
      live.openAt = (await $.clock.now()) + RETRY_MS
      return undefined
    } finally {
      live.opening = undefined
    }
    // the module was unloaded under it
  })().catch(() => undefined)
  return live.opening
}

async function ownBoard(store: Store, now: number): Promise<Board | null> {
  const get = async (id: string): Promise<Board | null> => {
    try {
      const b = (await store.get(id)) as unknown as Board
      return b.owner === live.sessionId ? b : null
    } catch (err) {
      if (err instanceof BoardError && err.status === 404) return null
      throw err
    }
  }
  if (live.boardId !== '') {
    const b = await get(live.boardId)
    if (b !== null) return b
    live.boardId = ''
    live.lookup = true
  }
  if (!live.lookup && now < live.lookupAt) return null
  live.lookup = false
  live.lookupAt = now + LOOKUP_MS
  const id = await store.ownedBy(live.sessionId)
  if (id === '') return null
  const b = await get(id)
  if (b !== null) live.boardId = id
  return b
}

function counts(data: Board): { queued: number; unseen: number; answeredAt: number } {
  let queued = 0
  let unseen = 0
  let answeredAt = 0
  for (const p of data.pins) {
    if (!p.answer) {
      if (p.changed || p.unseen) unseen++
      continue
    }
    queued++
    const at = p.answer.at ? Date.parse(p.answer.at) : 0
    if (at > answeredAt) answeredAt = at
  }
  return { queued, unseen, answeredAt }
}

// A compaction may summarise the note away; the skill keeps the same text.
async function brief($: EngineInterface, sessionId: string) {
  if ((await read($, noted)).includes(sessionId)) return
  try {
    const res = await $.session.append({ message: { type: 'user', name: 'pinboard.rules', content: [{ type: 'text', text: RULES }] } })
    if (res.deny !== undefined) {
      $.ui.log(`pinboard: the rules were not handed over: ${res.deny}`, { to: 'debug' })
      return
    }
  } catch (err) {
    $.ui.log(`pinboard: the rules were not handed over: ${reason(err)}`, { to: 'debug' })
    return
  }
  await update($, noted, ids => [...ids.filter(id => id !== sessionId), sessionId].slice(-20))
}

async function poll($: EngineInterface) {
  if (live.polling || live.off || live.closed !== '') return
  live.polling = true
  try {
    const now = await sync($)
    const sessionId = await $.session.id()
    if (sessionId !== live.sessionId) {
      // /clear empties the conversation, so the rules go again. The first tick finds the session that session.start
      // briefed.
      if (live.sessionId !== '') await brief($, sessionId)
      // What was typed and what lingers belong to the board of the session before, whose pin IDs the next board reuses.
      live.sessionId = sessionId
      live.boardId = ''
      live.lookup = true
      live.typed.clear()
      live.dirty.clear()
      live.gone = []
    }
    const store = live.store
    if (!store) {
      if (!live.opening) void open($)
      return
    }
    if (live.unflush && now >= live.retryAt) await unflush($, store)
    if (live.confirm !== '') await confirm($, store, live.confirm)

    const data = await ownBoard(store, now)
    const tally = data ? counts(data) : undefined
    const view: BoardView = data && tally ? { id: data.id, unseen: tally.unseen, queued: tally.queued } : null
    const shown = await read($, board)
    if (JSON.stringify(shown) !== JSON.stringify(view)) await update($, board, () => view)

    if (!data || !tally) {
      live.gone = []
      if ((await read($, boardData)) !== null) await update($, boardData, () => null)
      return
    }
    await show($, data)
    await saveDrafts($, data.id)
    await nameBoard($, store, data, now)
    if (tally.queued !== live.lastQueued) {
      live.lastQueued = tally.queued
      live.queuedChangedAt = now
    }
    const quietSince = Math.max(tally.answeredAt, live.queuedChangedAt)
    const idle = !live.busy && !live.sending && !live.unflush
    if (tally.queued > 0 && idle && now >= live.retryAt && now - quietSince >= QUIET_MS) await deliver($, store, data.id)
  } catch (err) {
    // the next tick tries again
    $.ui.log(`pinboard: ${reason(err)}`, { to: 'debug' })
  } finally {
    live.polling = false
  }
}

async function deliver($: EngineInterface, store: Store, id: string) {
  live.sending = true
  try {
    let flushed
    try {
      flushed = await store.flush(id)
    } catch {
      live.retryAt = (await $.clock.now()) + RETRY_MS
      return
    }
    if (!flushed.text) return
    live.busy = true
    let entered = false
    try {
      entered = (await $.prompt.submit({ text: flushed.text })).drop === undefined
    } catch {
      // not entered
    }
    if (entered) {
      await confirm($, store, id)
      return
    }
    live.busy = false
    live.retryAt = (await $.clock.now()) + RETRY_MS
    live.unflush = { board: id, answers: flushed.answers }
    await unflush($, store)
  } finally {
    live.sending = false
  }
}

// A refusal of the store is final unless the board was busy (409); any other failure is tried again by the poll.
async function confirm($: EngineInterface, store: Store, id: string) {
  try {
    await store.delivered(id)
    live.confirm = ''
  } catch (err) {
    live.confirm = err instanceof BoardError && err.status !== 409 ? '' : id
    $.ui.log(`pinboard: confirming the delivery: ${reason(err)}`, { to: 'debug' })
  }
}

// A refusal of the store is final unless the board was busy (409); any other failure is tried again by the poll.
async function unflush($: EngineInterface, store: Store) {
  if (!live.unflush) return
  const { board: id, answers } = live.unflush
  try {
    await store.unflush(id, answers)
    live.unflush = undefined
  } catch (err) {
    if (err instanceof BoardError && err.status !== 409) live.unflush = undefined
    else live.retryAt = (await $.clock.now()) + RETRY_MS
  }
}

async function show($: EngineInterface, data: Board) {
  // A change of drafts alone isn't drawn: the pane shows what was typed already (draftOf), and a redraw while the
  // user types flashes the focus ring of the field.
  const shown = await read($, boardData)
  if (shown !== null && sameButDrafts(shown, data)) return
  const here = new Set(data.pins.map(p => p.id))
  const left = shown?.id === data.id ? shown.pins.filter(p => !here.has(p.id)) : []
  live.gone = [...live.gone, ...left].filter(p => !here.has(p.id))
  if (left.length) {
    live.touchedAt = await $.clock.now()
    linger($).catch(() => {})
  }
  await update($, boardData, () => data)
}

async function linger($: EngineInterface) {
  if (live.lingering) return
  live.lingering = true
  try {
    for (;;) {
      const wait = live.touchedAt + LINGER_MS - (await $.clock.now())
      if (wait <= 0) break
      await $.clock.sleep(wait)
    }
    live.gone = []
    await $.ui.invalidate('ui.render')
  } finally {
    live.lingering = false
  }
}

function sameButDrafts(a: Board, b: Board): boolean {
  const strip = (x: Board) =>
    JSON.stringify({ ...x, updatedAt: '', pins: x.pins.map(({ draft: _, updatedAt: __, ...p }) => p) })
  return strip(a) === strip(b)
}

async function write($: EngineInterface, what: string, change: (store: Store, board: string) => Promise<unknown>): Promise<boolean> {
  const view = await read($, board)
  const store = live.store
  if (view === null || !store) return false
  try {
    await sync($)
    await change(store, view.id)
  } catch (err) {
    await update($, paneError, () => `${what}: ${reason(err).slice(0, 200)}`)
    return false
  }
  if ((await read($, paneError)) !== '') await update($, paneError, () => '')
  try {
    const data = (await store.get(view.id)) as unknown as Board
    if (data.owner === live.sessionId) await show($, data)
  } catch {
    // gone or taken meanwhile: the poll finds out
  }
  return true
}

// Ticks an update of the pin took away are left out, as the store leaves them out of the draft it keeps.
function draftOf(pin: Pin): Draft {
  const d: Draft = { ...(pin.draft ?? {}), ...(live.typed.get(pin.id) ?? {}) }
  if (d.choices) {
    d.choices = pin.multiple
      ? d.choices.filter(id => pin.options?.some(o => o.id === id)).slice(0, pin.maxChoices)
      : undefined
  }
  return d
}

const saveDraft = ($: EngineInterface, pin: Pin, d: Draft, empty = false) =>
  write($, `the draft of ${pin.id}`, (store, id) => (empty ? store.deleteDraft(id, pin.id) : store.putDraft(id, pin.id, d as ReplyInput)))

async function saveDrafts($: EngineInterface, id: string) {
  if (live.dirty.size === 0) return
  const data = await read($, boardData)
  if (data === null || data.id !== id) return
  for (const pinId of [...live.dirty]) {
    live.dirty.delete(pinId)
    const pin = data.pins.find(p => p.id === pinId)
    if (!pin || pin.answer) continue
    const d = draftOf(pin)
    const empty = !d.text && !d.output && d.choice === undefined && (d.choices ?? []).length === 0
    // What was typed stays in live.typed until the answer is sent: a saved draft doesn't redraw the pane
    // (sameButDrafts), so the board the pane holds may carry an older one.
    await saveDraft($, pin, d, empty)
  }
}

async function answer($: EngineInterface, pin: Pin, action: Action, extra: Partial<Answer> = {}) {
  const d = draftOf(pin)
  const body: Answer = { revision: d.revision ?? pin.revision, action }
  if (d.text) body.text = d.text
  if (pin.kind === 'task' && action === 'done' && d.output) body.output = d.output
  Object.assign(body, extra)
  live.dirty.delete(pin.id)
  const sent = await write($, `the answer to ${pin.id}`, (store, id) => store.putAnswer(id, pin.id, body as ReplyInput))
  if (sent) live.typed.delete(pin.id)
}

async function takeBack($: EngineInterface, pin: Pin) {
  await write($, `taking back the answer to ${pin.id}`, (store, id) => store.deleteAnswer(id, pin.id))
}

// Every element of a card is named with the pin ID first.
const pinOf = (element: string | undefined) => element?.split('-')[0] ?? ''

// The pane can't tell which cards are in view, so a pin counts as seen once the user touches it.
async function seen($: EngineInterface, element: string | undefined) {
  const pin = (await read($, boardData))?.pins.find(p => p.id === pinOf(element))
  if (pin && (pin.changed || pin.unseen) && !pin.answer) await write($, `marking ${pin.id} seen`, (store, id) => store.seen(id, pin.id))
}

// True when the event must go nowhere: the pin left the board, or the element is a field of a queued pin (Input has
// no read-only form).
async function touch($: EngineInterface, element: string | undefined, field = false): Promise<boolean> {
  live.touchedAt = await $.clock.now()
  const id = pinOf(element)
  if (live.gone.some(p => p.id === id)) return true
  return field && !!(await read($, boardData))?.pins.find(p => p.id === id)?.answer
}

async function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: PANE_TITLE })
}

type El = ElementTable
type Ctx = { el: El; folds: Folds; now: number; surface: string; gone: Set<string> }

const KIND_COLOR: Record<Pin['kind'], string> = {
  decision: 'suggestion',
  question: 'permission',
  approval: 'success',
  task: 'warning',
  critical: 'error',
  status: 'inactive',
}

const DONE: Record<Action, string> = {
  answer: 'Answered',
  acknowledge: 'Acknowledged',
  dismiss: 'Dismissed',
  approve: 'Approved',
  reject: 'Rejected',
  done: 'Done',
  rephrase: 'Rephrase asked',
}

function age(iso: string, now: number): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000))
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`
  return iso.slice(0, 10)
}

function size(bytes: number): string {
  return bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${(bytes / 1e3).toFixed(1)} kB` : `${(bytes / 1e6).toFixed(1)} MB`
}

async function toggleFold($: EngineInterface, pin: Pin, part: keyof Folds[string]) {
  await update($, folds, f => ({ ...f, [pin.id]: { ...(f[pin.id] ?? {}), [part]: !f[pin.id]?.[part] } }))
}

function typeInto(pin: Pin, field: 'text' | 'output', value: string) {
  live.typed.set(pin.id, { ...(live.typed.get(pin.id) ?? {}), [field]: value, revision: pin.revision })
  live.dirty.add(pin.id)
}

function summaryLine(c: Ctx, pin: Pin) {
  const { Text } = c.el
  const at = pin.summary.indexOf(': ')
  const lead = at > 0 && at <= 40 ? pin.summary.slice(0, at + 1) : ''
  const rest = lead ? pin.summary.slice(at + 1) : pin.summary
  const stale = (draftOf(pin).revision ?? pin.revision) < pin.revision || (pin.answer?.revision ?? pin.revision) < pin.revision
  return (
    <Text dimColor={c.gone.has(pin.id)}>
      {pin.badge ? <Text color={pin.badge === 'blocker' ? 'error' : 'subtle'}>[{pin.badge}] </Text> : null}
      {pin.changed ? <Text color="warning">[reworded] </Text> : null}
      {stale ? <Text color="warning">[written against an earlier wording] </Text> : null}
      {pin.rephrase ? <Text dimColor>[rephrase asked] </Text> : null}
      {lead ? <Text weight="semibold">{lead}</Text> : null}
      {rest}
      <Text dimColor> {age(pin.kind === 'status' ? pin.updatedAt : pin.createdAt, c.now)}</Text>
    </Text>
  )
}

// Only a task has a reply icon: Enter in its field sends Done, while the field of the other kinds sends the text.
function actions($: EngineInterface, c: Ctx, pin: Pin) {
  const { Box, Button, Text } = c.el
  const k = (a: string) => `${pin.id}-${a}`
  const icon = (key: string, glyph: string, label: string, press: () => unknown) => (
    <Button key={k(key)} label={label} plain onPress={() => press()}>
      {glyph}
    </Button>
  )
  if (pin.answer) {
    return (
      <Box flexDirection="row" gap={1} flexShrink={0}>
        <Text dimColor>{pin.answer.action === 'answer' ? 'Queued' : `${DONE[pin.answer.action]}, queued`}</Text>
        {icon('back', '↶', 'Take back', () => takeBack($, pin))}
      </Box>
    )
  }
  const rephrase = icon('rephrase', '↻', 'Rephrase', () => answer($, pin, 'rephrase'))
  const dismiss = icon('dismiss', '✕', 'Dismiss', () => answer($, pin, 'dismiss'))
  const buttons = []
  switch (pin.kind) {
    case 'decision':
    case 'question': {
      buttons.push(
        // Read at the press: typing draws nothing again.
        icon('send', '✓', 'Send', () => {
          const d = draftOf(pin)
          const picked = d.choices ?? []
          return picked.length > 0 || !!d.text
            ? answer($, pin, 'answer', pin.multiple ? { choices: picked } : {})
            : $.ui.focus({ requestId: PANE, key: k('text') })
        }),
        rephrase,
        dismiss,
      )
      break
    }
    case 'approval':
      buttons.push(
        icon('approve', '✓', 'Approve', () => answer($, pin, 'approve')),
        rephrase,
        icon('reject', '✕', 'Reject', () => answer($, pin, 'reject')),
      )
      break
    case 'task':
      buttons.push(icon('done', '✓', 'Done', () => answer($, pin, 'done')))
      // none beside a paste box: that task has no text field
      if (!pin.paste) {
        buttons.push(
          icon('reply', '↩', 'Reply instead', () =>
            draftOf(pin).text ? answer($, pin, 'answer') : $.ui.focus({ requestId: PANE, key: k('text') }),
          ),
        )
      }
      buttons.push(rephrase, dismiss)
      break
    case 'critical':
      buttons.push(icon('ack', '✓', 'Acknowledge', () => answer($, pin, 'acknowledge')))
      break
    case 'status':
      buttons.push(dismiss)
      break
  }
  return (
    <Box flexDirection="row" gap={1} flexShrink={0}>
      {buttons}
    </Box>
  )
}

function options($: EngineInterface, c: Ctx, pin: Pin) {
  const { Box, Button, Text } = c.el
  if (!pin.options?.length) return null
  const d = draftOf(pin)
  const queued = pin.answer
  const picked = new Set(pin.multiple ? (queued?.choices ?? d.choices ?? []) : [queued?.choice ?? ''])
  const full = pin.multiple && pin.maxChoices !== undefined && picked.size >= pin.maxChoices
  const press = async (id: string) => {
    if (!pin.multiple) {
      if (queued?.choice === id) return takeBack($, pin)
      return answer($, pin, 'answer', { choice: id })
    }
    if (queued) await takeBack($, pin)
    const next = new Set(picked)
    if (next.has(id)) next.delete(id)
    else if (!full) next.add(id)
    else return
    const choices = [...next]
    // Drawn from here: a saved draft alone doesn't redraw the pane (sameButDrafts), and the ticks must show.
    live.typed.set(pin.id, { ...(live.typed.get(pin.id) ?? {}), choices, revision: pin.revision })
    await $.ui.invalidate('ui.render')
    // The pin as the board has it now: a take-back made the text of the answer the draft again.
    const current = (await read($, boardData))?.pins.find(p => p.id === pin.id) ?? pin
    await saveDraft($, current, draftOf(current))
  }
  return (
    <Box flexDirection="column">
      {pin.options.map(o => {
        const ticked = picked.has(o.id)
        const mark = pin.multiple ? (ticked ? '☑ ' : '☐ ') : ticked ? '● ' : '○ '
        return (
          // A Button keeps its label on one line, so a long description would run off the pane.
          <Box key={`${pin.id}-opt-${o.id}-row`} flexDirection="column">
            <Button key={`${pin.id}-opt-${o.id}`} plain dimColor={!ticked && (full || !!queued)} onPress={() => press(o.id)}>
              {mark}
              {o.label}
            </Button>
            {o.description ? (
              <Box paddingLeft={2}>
                <Text dimColor>{o.description}</Text>
              </Box>
            ) : null}
          </Box>
        )
      })}
    </Box>
  )
}

function fields($: EngineInterface, c: Ctx, pin: Pin) {
  const { Box, Code, Button, Input, Text } = c.el
  // typing in the fields of a queued pin goes nowhere (touch)
  const d = pin.answer ?? draftOf(pin)
  const out = []
  if (pin.kind === 'task' && pin.command) {
    out.push(
      <Box flexDirection="column">
        <Code source={pin.command} language="sh" />
        {/* The code block of the terminal has no copy control; the other surfaces draw one. */}
        {c.surface === 'terminal' ? (
          <Button
            key={`${pin.id}-copy`}
            label="Copy command"
            dimColor
            onPress={p => $.ui.copy({ text: pin.command ?? '', surface: p.surface })}
          />
        ) : null}
      </Box>,
    )
  }
  // The desktop app draws the submit label as a button beside the field, an empty one as a blank square, and the ✓
  // on the card already sends.
  if (pin.kind === 'task' && pin.paste) {
    if (pin.warning) out.push(<Text color="warning">{pin.warning}</Text>)
    out.push(
      <Input
        key={`${pin.id}-output`}
        placeholder="Output"
        rows={4}
        value={d.output ?? ''}
        submitLabel="↵"
        onInput={v => typeInto(pin, 'output', v)}
        onSubmit={v => {
          typeInto(pin, 'output', v)
          return answer($, pin, 'done')
        }}
      />,
    )
  }
  // A task with a paste box has no reply field: whatever the user would say goes at the end of the output.
  if (pin.kind === 'status' || (pin.kind === 'task' && pin.paste)) return out
  const submit: Record<string, Action> = { critical: 'acknowledge', task: 'done' }
  out.push(
    <Input
      key={`${pin.id}-text`}
      placeholder={pin.kind === 'critical' ? 'Note (optional)' : 'Reply'}
      value={d.text ?? ''}
      submitLabel="↵"
      onInput={v => typeInto(pin, 'text', v)}
      onSubmit={v => {
        typeInto(pin, 'text', v)
        const multi = pin.multiple ? { choices: draftOf(pin).choices ?? [] } : {}
        return answer($, pin, submit[pin.kind] ?? 'answer', multi)
      }}
    />,
  )
  return out
}

// The pane opens no file and no other session: those targets are copied.
function linkHref(l: Link): string | undefined {
  const target = l.target.trim()
  const commit = l.kind === 'commit' ? /^([\w.-]+)\/([\w.-]+)@([0-9a-f]{4,40})$/i.exec(target) : null
  if (commit) return `https://github.com/${commit[1]}/${commit[2]}/commit/${commit[3]}`
  return ['url', 'issue', 'commit'].includes(l.kind) && /^https?:\/\//i.test(target) ? target : undefined
}

function extras($: EngineInterface, c: Ctx, pin: Pin) {
  const { Box, Button, Code, Link, Markdown, Text } = c.el
  const f = c.folds[pin.id] ?? {}
  const row = []
  ;(pin.links ?? []).forEach((l, i) => {
    const href = linkHref(l)
    const target = l.target.trim()
    row.push(
      href ? (
        <Link href={href} label={l.label ?? target} />
      ) : (
        <Button
          key={`${pin.id}-link-${i}`}
          label={`Copy ${target}`}
          plain
          dimColor
          onPress={async p => {
            const { isCopied } = await $.ui.copy({ text: target, surface: p.surface })
            $.ui.toast(isCopied ? `Copied ${target}` : `Could not copy ${target}`)
          }}
        >
          {l.label ? `${l.label}: ` : ''}
          {l.kind} {target}
        </Button>
      ),
    )
  })
  if (pin.source) row.push(<Text dimColor>from {pin.source.name ?? pin.source.agent}</Text>)
  const toggle = (part: 'detail' | 'attachments' | 'previous', label: string) =>
    row.push(
      <Button key={`${pin.id}-fold-${part}`} plain dimColor onPress={() => toggleFold($, pin, part)}>
        {f[part] ? '▾ ' : '▸ '}
        {label}
      </Button>,
    )
  if (pin.detail) toggle('detail', 'Details')
  if (pin.attachments?.length) toggle('attachments', `Attachments (${pin.attachments.length})`)
  if (pin.previous) toggle('previous', 'Earlier wording')
  if (pin.rephrase?.note) row.push(<Text dimColor>rephrase note: {pin.rephrase.note}</Text>)

  const body = []
  if (f.detail && pin.detail) body.push(<Markdown text={pin.detail} />)
  if (f.attachments) {
    ;(pin.attachments ?? []).forEach(a => {
      body.push(<Text weight="semibold">{a.name}</Text>)
      if (a.type === 'diff') body.push(<Code source={a.content ?? ''} format="diff" />)
      else if (a.type === 'text') body.push(<Code source={a.content ?? ''} path={a.name} />)
      else {
        // no element draws an image
        body.push(<Text dimColor>image, {size(a.size ?? 0)}</Text>)
      }
    })
  }
  if (f.previous && pin.previous) {
    body.push(<Text dimColor>Revision {pin.previous.revision}: {pin.previous.summary ?? ''}</Text>)
    if (pin.previous.detail) body.push(<Markdown text={pin.previous.detail} dimColor />)
  }
  if (row.length === 0 && body.length === 0) return null
  return (
    <Box flexDirection="column">
      {row.length ? (
        <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
          {row}
        </Box>
      ) : null}
      {body}
    </Box>
  )
}

function pinCard($: EngineInterface, c: Ctx, pin: Pin) {
  const { Box, Text } = c.el
  const known = pin.kind in KIND_COLOR
  return (
    <Box
      key={`pin-${pin.id}`}
      flexDirection="column"
      gap="xs"
      borderStyle="round"
      borderColor={c.gone.has(pin.id) || !known ? 'inactive' : KIND_COLOR[pin.kind]}
      paddingX={1}
    >
      <Box flexDirection="row" justifyContent="space-between" alignItems="flex-start" gap={1}>
        <Box flexDirection="column" flexGrow={1} flexShrink={1}>
          {summaryLine(c, pin)}
        </Box>
        {known ? actions($, c, pin) : null}
      </Box>
      {pin.kind === 'decision' || pin.kind === 'question' ? options($, c, pin) : null}
      {known ? (
        fields($, c, pin)
      ) : (
        <Text dimColor>A "{pin.kind}" pin. This version of the board doesn't know the kind and can't answer it.</Text>
      )}
      {extras($, c, pin)}
    </Box>
  )
}

function boardPane($: EngineInterface, c: Ctx, data: Board, error: string, placement: string) {
  const { Box, Button, Text } = c.el
  const waiting = data.pins.filter(p => p.kind !== 'status' && !p.answer).length
  const queued = data.pins.filter(p => p.answer).length
  const counts = `${waiting} waiting${queued ? `, ${queued} queued` : ''}`
  if (placement === 'widget') {
    return (
      <Box flexDirection="column">
        <Text weight="semibold">{data.name ?? 'Pinboard'}</Text>
        <Text dimColor>{counts}</Text>
      </Box>
    )
  }
  // Board order is the order of the pin IDs, so the pins that left sort back into place.
  const num = (p: Pin) => Number(p.id.slice(1))
  const pins = [...data.pins, ...live.gone].sort((a, b) => num(a) - num(b))
  const critical = pins.filter(p => p.kind === 'critical')
  const main = pins.filter(p => p.kind !== 'critical' && p.kind !== 'status')
  const status = pins
    .filter(p => p.kind === 'status')
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  const clearable = status.filter(p => !p.answer && !c.gone.has(p.id))
  return (
    <Box flexDirection="column" gap="md">
      <Box flexDirection="column">
        <Text weight="semibold" wrap="end">
          {data.name ?? data.id}
        </Text>
        <Text dimColor>{counts}</Text>
      </Box>
      {error ? <Text color="error">{error}</Text> : null}
      {critical.map(p => pinCard($, c, p))}
      {main.length === 0 && critical.length === 0 ? <Text dimColor>Nothing waits on you.</Text> : null}
      {main.map(p => pinCard($, c, p))}
      {status.length ? (
        <Box flexDirection="column" gap="sm">
          <Box flexDirection="row" justifyContent="space-between">
            <Text dimColor weight="semibold">
              Status
            </Text>
            {clearable.length ? (
              <Button
                key="clear-status"
                label="Clear all"
                plain
                dimColor
                onPress={async () => {
                  for (const p of clearable) await answer($, p, 'dismiss')
                }}
              />
            ) : null}
          </Box>
          {status.map(p => pinCard($, c, p))}
        </Box>
      ) : null}
    </Box>
  )
}


export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (await $.env.get('PASEO_AGENT_ID')) {
      live.off = true
      // what a session held before Paseo ran it outlives the reload
      if ((await read($, board)) !== null) await update($, board, () => null)
      if ((await read($, boardData)) !== null) await update($, boardData, () => null)
      return next(e)
    }
    live.off = false
    // Closed lasts as long as the session: no tools, since every call would be refused.
    try {
      await ground($)
    } catch (err) {
      if (err instanceof Closed) {
        live.closed = reason(err)
        tell($, live.closed.slice(0, 500))
        return next(e)
      }
      // it may pass: the open tries again and says why
    }
    try {
      for (const tool of TOOLS) {
        await $.tool.register({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema as Record<string, unknown> })
      }
    } catch (err) {
      $.ui.toast(`Pinboard: no tools: ${reason(err).slice(0, 200)}`)
    }
    await brief($, await $.session.id())
    void open($)
    $.clock.every(1000, () => poll($))
    // Not /pinboard: the skill of the plugin has that name, and the engine refuses a command of the same name. A
    // refusal costs the command alone, never the rest of the start.
    try {
      await $.command.register({ name: 'pinboard-pane', description: 'Show the pinboard of this session in a pane' })
    } catch (err) {
      $.ui.toast(`Pinboard: no /pinboard-pane command: ${reason(err).slice(0, 200)}`)
    }
    return next(e)
  })

  on('command.run', { command: 'pinboard-pane' }, async $ => {
    // isPlaced is true when any surface draws the pane, which may not be the one the command came from.
    const { isPlaced } = await openPane($)
    const surfaces = (await $.session.surfaces()).join(', ') || 'none'
    return {
      text: isPlaced
        ? `Pinboard pane opened in the apps that draw panes (the desktop app, a terminal in fullscreen); the phone app draws none. Drawing this session: ${surfaces}.`
        : `No app attached draws the Pinboard pane right now. Drawing this session: ${surfaces}.`,
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const el = $.ui.resolve(e)
    const data = await read($, boardData)
    if (data === null) {
      return live.failure ? (
        <el.Text color="error">Pinboard: {live.failure}</el.Text>
      ) : (
        <el.Text dimColor>No board yet: the first pin of the agent makes one.</el.Text>
      )
    }
    const c: Ctx = {
      el,
      folds: await read($, folds),
      now: await $.clock.now(),
      surface: e.surface,
      gone: new Set(live.gone.map(p => p.id)),
    }
    return boardPane($, c, data, await read($, paneError), e.props.placement)
  })

  on('ui.press', { requestId: PANE }, async ($, e, next) => {
    if (await touch($, e.element)) return { element: e.element }
    const res = await next(e)
    await seen($, e.element)
    return res
  })
  on('ui.input', { requestId: PANE }, async ($, e, next) => {
    if (await touch($, e.element, true)) return { element: e.element, value: e.value }
    const res = await next(e)
    await seen($, e.element)
    return res
  })
  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    await touch($, e.element)
    const res = await next(e)
    if (e.origin.kind === 'person') await seen($, e.element)
    return res
  })
  on('ui.scroll', { requestId: PANE }, async ($, e, next) => {
    await touch($, undefined)
    return next(e)
  })

  // tool.run hears a tool only by its exact name. Answering at tool.call skips the permission check, which the
  // tools of this plugin don't need.
  on('tool.call', async ($, e, next) => {
    const name = e.tool.startsWith(PREFIX) ? e.tool.slice(PREFIX.length) : ''
    const props = PROPS.get(name)
    if (!props || live.off || live.closed !== '') return next(e)
    try {
      const store = await open($)
      if (!store) return { deny: `Pinboard: ${live.failure || 'the boards are not open yet'}` }
      const input = e as unknown as Record<string, unknown>
      const args = Object.fromEntries(Object.entries(input).filter(([k]) => props.has(k)))
      const { result, isError } = await callTool(store, name, await $.session.id(), args)
      const text = goJSON(result)
      return isError ? { deny: text } : { result: text }
    } catch (err) {
      return { deny: `Pinboard could not read or write the boards: ${reason(err).slice(0, 500)}` }
    }
    // whatever else goes wrong in the hook itself
  }).catch(() => ({ deny: 'Pinboard failed to answer; try again' }))

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) live.busy = true
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) live.busy = false
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const view = await read($, board)
    if (view === null) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)

    return (
      // Open on the right, so the counts coming and going never move it.
      <Box flexDirection="row" justifyContent="space-between" gap={1}>
        <Box flexDirection="row" flexShrink={1}>
          <Text>Pinboard</Text>
          {view.unseen > 0 ? <Text color="warning"> ●</Text> : null}
          {view.queued > 0 ? <Text dimColor> {view.queued} queued</Text> : null}
        </Box>
        <Box flexShrink={0}>
          <Button key="open" label="Open" onPress={() => openPane($)} />
        </Box>
      </Box>
    )
  })
}
