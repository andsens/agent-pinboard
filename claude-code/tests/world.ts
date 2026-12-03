import { mock } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { frame, unframe } from '../hooks/board/src/index'

// The engine beneath the plugin for a test: a file system in memory with the conditional writes of the engine, and
// the calls the plugin makes at a start. A test hands in a World, changes it as it goes, and reads back what the
// plugin did.

export const NOW = Date.parse('2026-12-02T12:00:00Z')
export const STATE = '/state/pinboard/claude-code'
export const CONFIG = '/home/u/.claude'

type On = Parameters<TestBody>[1]
type Engine = Parameters<TestBody>[0]
// The file events of the engine with conditional writes, which the types of an older engine do not name.
type Hook = (name: string, hook: (engine: unknown, e: any) => unknown) => void

/** A call that rejects as the engine does: the errno is the end of the message. */
const fails = (call: string, path: string, errno = 'ENOENT') => ({ deny: `$.fs.${call}(${path}) failed: ${errno}` })

/** The files of the engine in memory. A version is a number that no two writes share. */
export class Files {
  /** A file has the time of the test start unless a test gives it another. */
  readonly files = new Map<string, { text: string; version: number; mtimeMs?: number }>()
  /** An engine from before conditional writes: a stat has no version, and a write ignores its condition. */
  old = false
  /** Reads of a path that come back cut short before the whole text does, as under a writer. */
  readonly torn = new Map<string, number>()
  /**
   * What the next reads of a path see of a write in place that is under way, one entry per read: the file empty,
   * cut short, or the new start over the old end. With `moves`, the version changes at that read, as when the
   * writer finishes between two stats; without, it is the same before and after.
   */
  readonly glimpses = new Map<string, { sees: 'empty' | 'short' | 'mixed'; moves?: boolean }[]>()
  /** Conditional writes of a path that reject partway: the file is left cut short under a new version. */
  readonly failing = new Map<string, number>()
  /** Conditional writes of a path that land whole and reject all the same, as on a failed sync. */
  readonly landing = new Map<string, number>()
  /** Conditional writes of a path that reject with nothing written, while another session removes the file. */
  readonly vanishing = new Map<string, number>()
  /** Paths another session moves away first: a rename of one finds nothing. */
  readonly taken = new Set<string>()
  /** Every write and remove, as `write path` or `remove path`, refused ones as `refused write path`. */
  readonly log: string[] = []
  /** Runs before each conditional write lands, with its path: another session that gets in first. */
  before?: (path: string) => void
  private last = 100

  /** Puts a file there as it is, with no frame: what an earlier version left, or what a test wants read. */
  put(path: string, text: string): void {
    this.files.set(path, { text, version: ++this.last })
  }

  /** The text of a file the plugin wrote, without the frame; undefined when it is missing. */
  text(path: string): string | undefined {
    const file = this.files.get(path)
    if (file === undefined) return undefined
    const got = unframe(file.text)
    return got.verdict === 'torn' ? file.text : got.text
  }

  /** Whether the plugin framed the file. */
  framed(path: string): boolean {
    return this.files.get(path)?.text.startsWith('#pinboard ') ?? false
  }

  /** The board with an ID, as the plugin last wrote it. */
  board<T = { id: string; owner?: string; name?: string; pins: Record<string, any>[] }>(id: string): T {
    const text = this.text(`${STATE}/boards/${id}.json`)
    if (text === undefined) throw new Error(`no board ${id}`)
    return JSON.parse(text) as T
  }

  /** Writes a board as its owner session would, framed, under a new version. */
  setBoard(board: { id: string } & Record<string, unknown>): void {
    this.put(`${STATE}/boards/${board.id}.json`, frame(JSON.stringify(board, null, 2)))
  }

  /** The IDs of the boards there are. */
  boards(): string[] {
    const dir = `${STATE}/boards/`
    return [...this.files.keys()].filter(p => p.startsWith(dir) && p.endsWith('.json') && !p.slice(dir.length).includes('/')).map(p => p.slice(dir.length, -5))
  }

  private isDir(path: string): boolean {
    const dir = `${path.replace(/\/+$/, '')}/`
    return [...this.files.keys()].some(p => p.startsWith(dir))
  }

  hook(on: On): void {
    const at = on as unknown as Hook
    at('fs.stat', (_, e) => {
      const manifest = e.path.endsWith('/.claude-plugin/plugin.json')
      const file = this.files.get(e.path)
      const real = e.resolve ? { realPath: e.path } : {}
      if (manifest) return { value: { kind: 'file', size: 20, mtimeMs: 0, isLink: false, ...(this.old ? {} : { version: 1 }), ...real } }
      if (file) return { value: { kind: 'file', size: new TextEncoder().encode(file.text).length, mtimeMs: file.mtimeMs ?? NOW, isLink: false, ...(this.old ? {} : { version: file.version }), ...real } }
      if (this.isDir(e.path)) return { value: { kind: 'dir', size: 4096, mtimeMs: 0, isLink: false, ...(this.old ? {} : { version: 1 }), ...real } }
      return fails('stat', e.path)
    })
    at('fs.read', (_, e) => {
      if (e.path.endsWith('/.claude-plugin/plugin.json')) return { value: JSON.stringify({ name: 'pinboard' }) }
      const file = this.files.get(e.path)
      if (file === undefined) return fails('read', e.path, this.isDir(e.path) ? 'EISDIR' : 'ENOENT')
      if (e.as === 'bytes') {
        const bytes = new TextEncoder().encode(file.text).slice(e.offset ?? 0, (e.offset ?? 0) + (e.length ?? file.text.length))
        return { value: { base64: btoa(String.fromCharCode(...bytes)) } }
      }
      const glimpse = this.glimpses.get(e.path)?.shift()
      if (glimpse) {
        if (glimpse.moves) file.version = ++this.last
        const half = Math.floor(file.text.length / 2)
        return { value: glimpse.sees === 'empty' ? '' : glimpse.sees === 'short' ? file.text.slice(0, half) : `${file.text.slice(0, half)}${'x'.repeat(half + 9)}` }
      }
      const left = this.torn.get(e.path) ?? 0
      if (left > 0) {
        this.torn.set(e.path, left - 1)
        return { value: file.text.slice(0, Math.floor(file.text.length / 2)) }
      }
      return { value: file.text }
    })
    at('fs.write', (_, e) => {
      if (e.ifVersion !== undefined) {
        const before = this.before
        this.before = undefined
        before?.(e.path)
      }
      const current = this.files.get(e.path)?.version ?? 0
      if (!this.old && e.ifVersion !== undefined && e.ifVersion !== current) {
        this.log.push(`refused write ${e.path}`)
        return { value: { isSet: false, version: current } }
      }
      const failing = e.ifVersion === undefined ? 0 : (this.failing.get(e.path) ?? 0)
      if (failing > 0) {
        this.failing.set(e.path, failing - 1)
        this.put(e.path, e.text.slice(0, Math.floor(e.text.length / 2)))
        this.log.push(`failed write ${e.path}`)
        return fails('write', e.path, 'EIO')
      }
      const landing = e.ifVersion === undefined ? 0 : (this.landing.get(e.path) ?? 0)
      if (landing > 0) {
        this.landing.set(e.path, landing - 1)
        this.put(e.path, e.text)
        this.log.push(`landed and failed write ${e.path}`)
        return fails('write', e.path, 'EIO')
      }
      const vanishing = e.ifVersion === undefined ? 0 : (this.vanishing.get(e.path) ?? 0)
      if (vanishing > 0) {
        this.vanishing.set(e.path, vanishing - 1)
        this.files.delete(e.path)
        this.log.push(`failed write ${e.path}`)
        return fails('write', e.path, 'ENOSPC')
      }
      this.put(e.path, e.text)
      this.log.push(`write ${e.path}`)
      return { value: this.old || e.ifVersion === undefined ? undefined : { isSet: true, version: this.last } }
    })
    at('fs.remove', (_, e) => {
      const current = this.files.get(e.path)?.version ?? 0
      if (e.ifVersion !== undefined && e.ifVersion !== current) return { value: { isDeleted: false, version: current } }
      if (current === 0) return e.ifVersion === undefined ? fails('remove', e.path) : { value: { isDeleted: false, version: 0 } }
      this.files.delete(e.path)
      this.log.push(`remove ${e.path}`)
      return { value: e.ifVersion === undefined ? undefined : { isDeleted: true, version: 0 } }
    })
    at('fs.list', (_, e) => {
      const dir = `${e.path.replace(/\/+$/, '')}/`
      const names = new Map<string, 'file' | 'dir'>()
      for (const path of this.files.keys()) {
        if (!path.startsWith(dir)) continue
        const rest = path.slice(dir.length)
        const cut = rest.indexOf('/')
        names.set(cut < 0 ? rest : rest.slice(0, cut), cut < 0 ? 'file' : 'dir')
      }
      if (names.size === 0) return fails('list', e.path, this.files.has(e.path) ? 'ENOTDIR' : 'ENOENT')
      return { value: [...names].sort().map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })) }
    })
    at('fs.rename', (_, e) => {
      if (this.taken.delete(e.from)) this.files.delete(e.from)
      const file = this.files.get(e.from)
      if (file === undefined) return fails('rename', e.from)
      this.files.delete(e.from)
      this.files.set(e.to, file)
      this.log.push(`rename ${e.from} ${e.to}`)
      return { value: undefined }
    })
    at('fs.copy', (_, e) => {
      const file = this.files.get(e.from)
      if (file === undefined) return fails('copy', e.from)
      this.put(e.to, file.text)
      this.log.push(`copy ${e.to}`)
      return { value: undefined }
    })
  }
}

/** A core of an earlier version on a port, as `core.json` names it. */
export type OldCore = { id: string; version: string; exits: boolean; live: boolean; /** It accepts and never answers. */ silent?: boolean }

export type World = {
  files: Files
  env: Record<string, string>
  session: string
  /** The title of the session in the desktop app; undefined outside it. */
  title?: string
  /** What the engine makes of a submitted prompt: it enters, it is refused, or the call fails. */
  submit: 'enter' | 'drop' | 'fail'
  /** Runs when a prompt is submitted, before the engine answers. */
  onSubmit?: (text: string) => void
  /** The programs that answer on an address, by base URL. */
  cores: Map<string, OldCore>
  prompts: string[]
  /** Every request, as `METHOD url body`. */
  reqs: string[]
  tools: string[]
  /** The notes the plugin appended to the conversation, by their text; refused with this reason when set. */
  notes: string[]
  noteDeny?: string
  commands: string[]
  toasts: string[]
  logs: string[]
  copied: string[]
}

/** The files of a machine where Claude Code runs: its configuration directory is there. */
const machine = () => {
  const files = new Files()
  files.put(`${CONFIG}/settings.json`, '{}')
  return files
}

export const world = (over: Partial<World> = {}): World => ({
  files: machine(),
  env: { XDG_STATE_HOME: '/state', HOME: '/home/u' },
  session: 's1',
  submit: 'enter',
  cores: new Map(),
  prompts: [],
  reqs: [],
  tools: [],
  notes: [],
  commands: [],
  toasts: [],
  logs: [],
  copied: [],
  ...over,
})

/** Puts the engine of a world beneath the plugin; nothing starts yet. Gives the clock, which a test moves. */
export function engine(on: On, w: World) {
  const clock = mock.clock(on, { now: NOW })
  const reply = (status: number, body?: unknown) => ({
    value: { status, ok: status >= 200 && status < 300, headers: {}, text: body === undefined ? '' : JSON.stringify(body) },
  })
  w.files.hook(on)
  on('env.get', (_, e) => ({ value: w.env[e.name] }))
  on('session.id', () => ({ value: w.session }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.machine', () => ({
    value: { sysname: 'Linux', release: '6.18.0', machine: 'x86_64', packageManagers: [], runtimes: [] },
  }))
  on('command.register', (_, e) => {
    w.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('mcp.call', () =>
    w.title === undefined
      ? { value: { isError: true, content: [] } }
      : { value: { isError: false, content: [{ type: 'text', text: JSON.stringify({ title: w.title }) }] } },
  )
  on('tool.register', (_, e) => {
    w.tools.push(e.name)
    return { value: { tool: `mcp__pinboard__${e.name}` } }
  })
  on('session.append', (_, e, next) => {
    if (w.noteDeny !== undefined) return { deny: w.noteDeny }
    w.notes.push(e.message.content.map(b => (b.type === 'text' ? b.text : '')).join(''))
    return next(e)
  })
  on('turn.complete', () => ({ text: '' }))
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    w.logs.push(e.text ?? '')
    return { value: undefined }
  })
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.copy', (_, e) => {
    w.copied.push(e.text)
    return { value: { isCopied: true } }
  })
  on('prompt.submit', (_, e) => {
    w.prompts.push(e.text)
    w.onSubmit?.(e.text)
    if (w.submit === 'fail') throw new Error('no session')
    return w.submit === 'drop' ? { drop: 'a hook refused it' } : { text: e.text }
  })
  on('http.fetch', (_, e) => {
    const [, base, path] = /^(http:\/\/[^/]+)(\/.*)$/.exec(e.url) ?? []
    w.reqs.push(`${e.init?.method ?? 'GET'} ${e.url} ${typeof e.init?.body === 'string' ? e.init.body : ''}`.trim())
    const core = w.cores.get(base ?? '')
    // nothing listens: the engine rejects
    if (core === undefined || !core.live) throw new Error(`$.http.fetch(${e.url}) failed: ECONNREFUSED`)
    if (core.silent) return new Promise<never>(() => {})
    if (path === '/api/health') return reply(200, { name: 'pinboard', version: core.version, state: STATE, id: core.id })
    if (path === '/api/exit') {
      if (core.exits) core.live = false
      return reply(core.exits ? 200 : 409)
    }
    return reply(404)
  })
  return clock
}

/** Starts a session on the engine of a world, and gives the clock. */
export async function start($: Engine, on: On, w: World) {
  const clock = engine(on, w)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return clock
}

export const seconds = async (clock: { advance: (ms: number) => Promise<void> }, n: number) => {
  for (let i = 0; i < n; i++) await clock.advance(1000)
}

/** Calls a tool of the plugin as the model would, and gives its result parsed, or the refusal under `deny`. */
export async function call($: Engine, tool: string, input: Record<string, unknown> = {}): Promise<any> {
  const res = (await ($ as unknown as { tool: { call(e: unknown): Promise<any> } }).tool.call({
    tool: `mcp__pinboard__${tool}`,
    tool_use_id: `use-${tool}`,
    ...input,
  })) as { result?: string; deny?: string; text?: string; isError?: boolean }
  const text = res.result ?? res.deny ?? res.text ?? ''
  try {
    return { ...(JSON.parse(text) as object), ...(res.deny !== undefined || res.isError ? { denied: true } : {}) }
  } catch {
    return { text, ...(res.deny !== undefined || res.isError ? { denied: true } : {}) }
  }
}
