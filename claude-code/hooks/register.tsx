import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, PluginOptions, Register } from 'claude-code'

import type { Action, Answer, Board, BoardData, BoardView, Draft, Folds, Link, Pin } from '../types'
import { OLD_PORT, ask, cacheHome, coreFile, downloadCore, oldCoreRuns, older, platform, probe, releaseTag, releasesUrl, stateHome, stopListener } from './core'
import type { Core } from './core'

// Delivery waits this long after the last answer change (docs/contracts.md section 7).
const QUIET_MS = 3000
const RETRY_MS = 30000
// A core that doesn't answer for this many polls in a row is looked for again, and started at most once per RETRY_MS.
const DOWN_POLLS = 5
// A pin that left the board stays drawn until the pane has had no press, typing, focus change or scroll for this long
// (docs/contracts.md section 6).
const LINGER_MS = 2000
// The port of the core when the setting Port is unset. Fixed, so whatever was given the URL of the core once finds
// it there after the next start; one above the port of the Paseo plugin.
const DEFAULT_PORT = 48791
const PLUGIN = 'pinboard'
// The board is named after the session title (docs/contracts.md section 7), read this often; failed name writes
// wait from NAME_BACKOFF_MIN_MS, doubling up to NAME_BACKOFF_MAX_MS, as the Paseo bridge does.
const TITLE_MS = 10000
const NAME_BACKOFF_MIN_MS = 5000
const NAME_BACKOFF_MAX_MS = 300000
const BOARD_NAME_MAX = 60

const board = atom({ plugin: 'pinboard', key: 'board' } as const, null as BoardView)
// The board the pane draws, and what it has unfolded. Change a tag when the shape of its value changes: it declines
// what an earlier version stored, which outlives a reload.
const boardData = atom({ plugin: 'pinboard', key: 'boardData' } as const, null as BoardData, { shape: 'board-1' })
const folds = atom({ plugin: 'pinboard', key: 'folds' } as const, {} as Folds, { shape: 'folds-1' })
const paneError = atom({ plugin: 'pinboard', key: 'error' } as const, '')

// The pane that draws the board natively, beside the chat.
const PANE = 'board'
const PANE_TITLE = 'Pinboard'

type BoardRow = {
  id: string
  owner?: string
  name?: string
  queued: number
  unseen: number
  updatedAt?: string
  answeredAt?: string
}
type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> }
type McpContent = { type: string; text?: string }

// Module state: starts over on a reload, which is fine, since everything is read again from the core.
const live = {
  // The base URL of the core in use, empty while there is none, the version of its build, and the state directory
  // this plugin keeps its core in (ensure).
  core: '',
  version: '',
  state: '',
  // The tools below are those of the core in use; a core of another version has them registered again.
  registered: false,
  // The core on the old shared port was pointed out, or a start found none to point out.
  oldCoreChecked: false,
  // The setting Binary; empty to find the core (resolveCore)
  binary: '',
  // The setting Port
  port: DEFAULT_PORT,
  // The toast of the last start that brought up no core; empty once a core is in use (tell).
  failure: '',
  // The core of the release once found or downloaded, while it is (resolveCore)
  download: undefined as Promise<string | undefined> | undefined,
  // The session whose board the state below belongs to; it changes without a session.start (/clear, a resume).
  sessionId: '',
  // The tools of the core, registered under this plugin once the core answered, each with the names of the
  // properties of its input schema: tool.call mixes engine fields (tool_use_id, the agent loop) into the input.
  tools: new Map<string, Set<string>>(),
  // The server instructions of the core, empty until it answered initialize.
  instructions: '',
  // The main loop runs a turn: answers wait.
  busy: false,
  sending: false,
  polling: false,
  retryAt: 0,
  // The answers of a flush whose send failed and that the core didn't take back yet. Nothing is flushed while they
  // wait: a flush that takes something replaces what the core keeps for the unflush (docs/contracts.md section 4).
  unflush: undefined as { board: string; answers: unknown[] } | undefined,
  lastQueued: 0,
  queuedChangedAt: 0,
  downPolls: 0,
  startedAt: 0,
  // When to read the session title again, and the wait after a failed name write.
  titleAt: 0,
  nameBackoff: 0,
  // The updatedAt of the board the pane holds: a board whose row says otherwise is read again.
  boardUpdatedAt: '',
  // What the user typed in the pane and the core doesn't have yet, by pin ID; the poll saves it as the draft.
  typed: new Map<string, Partial<Draft>>(),
  dirty: new Set<string>(),
  // Pins that left the board and are still drawn, the time of the last thing the user did in the pane, and whether
  // the wait for LINGER_MS without any runs.
  gone: [] as Pin[],
  touchedAt: 0,
  lingering: false,
}

// The board name for a session title, as the Paseo bridge makes it: one line, at most BOARD_NAME_MAX characters,
// cut with an ellipsis.
function boardName(title: string): string {
  const line = title.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length <= BOARD_NAME_MAX ? line : `${chars.slice(0, BOARD_NAME_MAX - 1).join('').trimEnd()}…`
}

// The title of this session in the desktop app, from its ccd_session_mgmt server; undefined outside the app
// (a terminal session has no such server) or while the session has no title. The plugin API has none of its own.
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

// Names the board after the session when the title differs from the name; a board keeps its name while the
// session has no title.
async function nameBoard($: EngineInterface, row: BoardRow, now: number) {
  if (now < live.titleAt) return
  live.titleAt = now + TITLE_MS
  const title = await sessionTitle($)
  if (title === undefined) return
  const name = boardName(title)
  if (name === (row.name ?? '')) return
  let ok = false
  try {
    const res = await $.http.fetch(`${live.core}/api/boards/${row.id}/name`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    ok = res.ok
  } catch {
    ok = false
  }
  if (ok) {
    live.nameBackoff = 0
  } else {
    live.nameBackoff = Math.min(Math.max(live.nameBackoff * 2, NAME_BACKOFF_MIN_MS), NAME_BACKOFF_MAX_MS)
    live.titleAt = now + live.nameBackoff
  }
}

// Port 0 is a free port, which the core keeps from one start to the next through core.json.
const validPort = (port: unknown): port is number =>
  typeof port === 'number' && Number.isInteger(port) && port >= 0 && port < 65536

function configure(options: PluginOptions) {
  if (validPort(options.port)) live.port = options.port
  if (typeof options.binary === 'string' && options.binary !== '') live.binary = options.binary
}

// Says why a start brought up no core: once, until the reason changes or a core is in use, since the start is tried
// again every RETRY_MS.
function tell($: EngineInterface, text: string) {
  if (text !== live.failure) $.ui.toast(text)
  live.failure = text
}

// The core to start: the setting Binary when set (the Nix package sets it to its own core); in a copy from a release
// (a version in plugin.json), the core of that release, downloaded into the cache on first start (core.ts); else, in
// a checkout, pinboard on the PATH. Undefined when the download failed, after a toast saying so.
async function resolveCore($: EngineInterface): Promise<string | undefined> {
  if (live.binary !== '') return live.binary
  const tag = await releaseTag($)
  if (tag === null) return 'pinboard'
  live.download ??= (async () => {
    try {
      const machine = await $.session.machine()
      const p = platform(machine.sysname, machine.machine)
      if (p === undefined) throw new Error(`no release builds a core for ${machine.sysname} on ${machine.machine}`)
      return await downloadCore($, { tag, platform: p, base: await releasesUrl($), cache: await cacheHome($, p.os) })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      tell(
        $,
        `Pinboard: no core of ${tag}: ${reason.slice(0, 300)}. Set Binary in /plugin configure pinboard@pinboard to a pinboard binary`,
      )
      // the next start tries again
      live.download = undefined
      return undefined
    }
  })()
  return live.download
}

// The version of the core this plugin would start, for the comparison with the one that runs: the tag of the release
// when the core comes from it, else what the binary says of itself. Null for a binary from before `--version`,
// undefined for one that did not run.
async function wantedVersion($: EngineInterface): Promise<string | null | undefined> {
  const tag = live.binary === '' ? await releaseTag($) : null
  if (tag !== null) return tag
  try {
    const res = await $.process.run([live.binary || 'pinboard', '--version'])
    return res.exitCode === 0 ? res.stdout : null
  } catch {
    return undefined
  }
}

const liveCore = async ($: EngineInterface, sysname: string): Promise<Core | undefined> => {
  const file = await coreFile($, live.state, sysname)
  return file === undefined ? undefined : probe($, file)
}

// Starts `pinboard serve --detach` on the port of the setting Port: the core detaches itself (a session of its own;
// on Windows, no console) and outlives Claude Code, with its output in core.log in its state directory, and the call
// returns once it listens. Whatever the start says, the probe decides: one that lost the state directory to the start
// of another session fails, and finds the core of that session.
async function startCore($: EngineInterface, sysname: string): Promise<Core | undefined> {
  const binary = await resolveCore($)
  if (binary === undefined) return undefined
  // A binary from before `--version` writes no core.json: its core would never be found again, so it is not started.
  if ((await wantedVersion($)) === null) {
    tell(
      $,
      `Pinboard: ${binary} is older than this plugin needs and is not started. Set Binary in /plugin configure pinboard@pinboard to a newer pinboard, or update the one there`,
    )
    return undefined
  }
  let failure = ''
  try {
    const res = await $.process.run([binary, 'serve', '--listen', `127.0.0.1:${live.port}`, '--state', live.state, '--detach'])
    if (res.exitCode !== 0) failure = (res.stderr || res.stdout).trim().slice(-300)
  } catch (err) {
    failure = String(err).slice(0, 200)
  }
  const core = await liveCore($, sysname)
  if (core === undefined) {
    // The words of the core for a taken port (listen in main.go).
    const taken = /address already in use/.test(failure)
      ? `another program holds port ${live.port}. Stop it, or set another Port in /plugin configure pinboard@pinboard: `
      : ''
    tell(
      $,
      `Pinboard: could not start ${binary}: ${taken}${failure || `no core answers for ${live.state}; see core.log there`}`,
    )
  }
  return core
}

// One release only: a detached core from before each host had a core of its own may still run on the old port,
// and nothing but the user can stop it. The command ends the holder of the port and no other core.
async function pointOutOldCore($: EngineInterface, sysname: string) {
  if (live.oldCoreChecked) return
  live.oldCoreChecked = true
  if (!(await oldCoreRuns($))) return
  $.ui.toast(
    `Pinboard: a core of an earlier version still runs on port ${OLD_PORT}, with the boards of earlier sessions; Claude Code has a core of its own now. The old one may belong to a Paseo or a Claude Code session with an older pinboard plugin, which starts it again: update or close that first, then stop the core with: ${stopListener(OLD_PORT, sysname)}`,
  )
}

// Finds the core of this plugin and makes it the one in use: the live core its state directory names; the core of
// this plugin in its place when that one is older; a new one when none runs. A replace and a start happen at most
// once per RETRY_MS. False while there is no core.
async function ensure($: EngineInterface): Promise<boolean> {
  const { sysname } = await $.session.machine()
  live.state ||= await stateHome($, sysname)
  const now = await $.clock.now()
  const mayStart = now - live.startedAt >= RETRY_MS
  let core = await liveCore($, sysname)
  // An older core is replaced only when there is a core to start in its place: one whose download failed stays.
  if (core && mayStart && older(core.version, await wantedVersion($)) === true && (await resolveCore($)) !== undefined) {
    // The core exits only while it still is the one probed. Whatever it answers, the start follows: it waits for
    // the state directory, or fails beside a core that stayed, which is then used.
    await ask($, `${core.url}/api/exit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: core.version, id: core.id }),
    })
    core = undefined
  }
  if (core === undefined) {
    if (!mayStart) return false
    live.startedAt = now
    if ((await coreFile($, live.state, sysname)) === undefined) await pointOutOldCore($, sysname)
    core = await startCore($, sysname)
    if (core === undefined) return false
  }
  live.failure = ''
  if (core.version !== live.version) live.registered = false
  live.core = core.url
  live.version = core.version
  // For scripts of the session: commands started from here on see it. A managed session may refuse the write.
  await $.env.set('PINBOARD_URL', core.url).catch(() => {})
  return true
}

async function mcp($: EngineInterface, method: string, params: Record<string, unknown>) {
  // The session ID as it is now: after /clear or a resume the process goes on under another.
  const res = await $.http.fetch(`${live.core}/mcp?agent=${encodeURIComponent(await $.session.id())}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const body = JSON.parse(res.text) as { result?: Record<string, unknown>; error?: { message: string } }
  if (body.error) throw new Error(body.error.message)
  return body.result ?? {}
}

// Registers the tools of the core under this plugin, as mcp__pinboard__<tool>, each call carrying the
// session ID as the agent: the per-session MCP address the Paseo bridge sets in agent.open.before.
async function registerTools($: EngineInterface) {
  const init = await mcp($, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'pinboard-claude-code', version: '0.1.0' },
  })
  live.instructions = typeof init.instructions === 'string' ? init.instructions : ''
  const list = (await mcp($, 'tools/list', {})) as { tools?: McpTool[] }
  for (const tool of list.tools ?? []) {
    await $.tool.register({
      name: tool.name,
      description: tool.description ?? tool.name,
      inputSchema: tool.inputSchema ?? { type: 'object' },
    })
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>
    live.tools.set(tool.name, new Set(Object.keys(props)))
  }
  live.registered = true
}

async function callTool($: EngineInterface, name: string, args: Record<string, unknown>) {
  const result = (await mcp($, 'tools/call', { name, arguments: args })) as {
    content?: McpContent[]
    isError?: boolean
  }
  const text = (result.content ?? [])
    .map(c => c.text ?? '')
    .filter(t => t !== '')
    .join('\n')
  return result.isError ? { deny: text || `${name} failed` } : { result: text }
}

async function poll($: EngineInterface) {
  if (live.polling) return
  live.polling = true
  try {
    const now = await $.clock.now()
    const sessionId = await $.session.id()
    if (sessionId !== live.sessionId) {
      // What was typed and what lingers belong to the board of the session before, whose pin IDs the next board reuses.
      live.sessionId = sessionId
      live.typed.clear()
      live.dirty.clear()
      live.gone = []
    }
    let res
    try {
      if (live.core !== '') res = await $.http.fetch(`${live.core}/api/boards`)
    } catch {
      res = undefined
    }
    if (!res?.ok) {
      live.downPolls += 1
      if (live.downPolls >= DOWN_POLLS) {
        live.downPolls = 0
        await ensure($)
      }
      return
    }
    live.downPolls = 0
    if (live.unflush && now >= live.retryAt) await unflush($)
    if (!live.registered) await registerTools($)

    const rows = (JSON.parse(res.text) as { boards: BoardRow[] }).boards
    const row = rows.find(b => b.owner === live.sessionId)

    const view: BoardView = row ? { id: row.id, unseen: row.unseen, queued: row.queued } : null
    const shown = await read($, board)
    if (JSON.stringify(shown) !== JSON.stringify(view)) await update($, board, () => view)

    if (!row) {
      live.gone = []
      if ((await read($, boardData)) !== null) await update($, boardData, () => null)
      live.boardUpdatedAt = ''
      return
    }
    await saveDrafts($, row.id)
    if (row.updatedAt !== live.boardUpdatedAt) await loadBoard($, row.id)
    await nameBoard($, row, now)
    if (row.queued !== live.lastQueued) {
      live.lastQueued = row.queued
      live.queuedChangedAt = now
    }
    const answeredAt = row.answeredAt ? Date.parse(row.answeredAt) : 0
    const quietSince = Math.max(answeredAt, live.queuedChangedAt)
    const idle = !live.busy && !live.sending && !live.unflush
    if (row.queued > 0 && idle && now >= live.retryAt && now - quietSince >= QUIET_MS) await deliver($, row.id)
  } catch {
    // Core mid-restart or an odd answer: try again next tick.
  } finally {
    live.polling = false
  }
}

// Implicit Go: flush the queue and send it as one prompt, which starts a turn once the session is idle.
async function deliver($: EngineInterface, id: string) {
  live.sending = true
  try {
    const res = await $.http.fetch(`${live.core}/api/boards/${id}/flush`, { method: 'POST' })
    if (!res.ok) {
      live.retryAt = (await $.clock.now()) + RETRY_MS
      return
    }
    const flushed = JSON.parse(res.text) as { text: string; answers: unknown[] }
    if (!flushed.text) return
    live.busy = true
    // A refused prompt (a hook, a limit of the host) resolves with `drop`; only a failure of the call rejects.
    let entered = false
    try {
      entered = (await $.prompt.submit({ text: flushed.text })).drop === undefined
    } catch {
      // not entered
    }
    if (!entered) {
      live.busy = false
      live.retryAt = (await $.clock.now()) + RETRY_MS
      live.unflush = { board: id, answers: flushed.answers }
      await unflush($)
    }
  } finally {
    live.sending = false
  }
}

// Puts the answers of a failed send back in the queue. A failure leaves them in live.unflush for the poll to try
// again, unless the core turned them down with a 4xx: a board that is gone has no queue to put them in, and a body
// the core refuses stays refused.
async function unflush($: EngineInterface) {
  if (!live.unflush) return
  const { board: id, answers } = live.unflush
  let status = 0
  try {
    status = (
      await $.http.fetch(`${live.core}/api/boards/${id}/unflush`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers }),
      })
    ).status
  } catch {
    // the core didn't answer
  }
  if (status >= 200 && status < 500) live.unflush = undefined
  else live.retryAt = (await $.clock.now()) + RETRY_MS
}

// Reads the board into the atom the pane draws.
async function loadBoard($: EngineInterface, id: string) {
  const res = await $.http.fetch(`${live.core}/api/boards/${encodeURIComponent(id)}`)
  if (res.status === 404) {
    await update($, boardData, () => null)
    live.boardUpdatedAt = ''
    return
  }
  if (!res.ok) return
  const data = JSON.parse(res.text) as Board
  live.boardUpdatedAt = data.updatedAt
  // A change of drafts alone isn't drawn again: the pane draws what was typed already (draftOf), and a redraw while
  // the user types, after each draft the poll saves, flashed the focus ring of the field.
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

// Drops the pins that left the board, all at once, when the user has done nothing in the pane for LINGER_MS, so no
// card moves under a click (docs/contracts.md section 6).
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

// A write of the core API, docs/contracts.md section 6. An error goes to the pane's top line; a write that works
// clears it and reads the board again, so the pane shows what the core made of it.
async function write($: EngineInterface, method: string, path: string, body?: unknown): Promise<boolean> {
  const view = await read($, board)
  if (view === null) return false
  let res
  try {
    res = await $.http.fetch(`${live.core}/api/boards/${encodeURIComponent(view.id)}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
  } catch (err) {
    await update($, paneError, () => `${method} ${path}: ${String(err).slice(0, 200)}`)
    return false
  }
  if (!res.ok) {
    let msg = res.text.trim()
    try {
      msg = (JSON.parse(msg) as { error?: string }).error ?? msg
    } catch {
      // Not JSON: the text as it came.
    }
    await update($, paneError, () => `${method} ${path}: ${res.status} ${msg.slice(0, 200)}`)
    return false
  }
  if ((await read($, paneError)) !== '') await update($, paneError, () => '')
  await loadBoard($, view.id)
  return true
}

const pinPath = (pin: Pin) => `/pins/${encodeURIComponent(pin.id)}`

// The draft of a pin as the pane holds it: what the core has, with what the user typed since on top. Its revision is
// that of the wording the user last typed or ticked against. Ticks an update of the pin took away are left out, as the
// core leaves them out of the draft it stores (docs/contracts.md section 4).
function draftOf(pin: Pin): Draft {
  const d: Draft = { ...(pin.draft ?? {}), ...(live.typed.get(pin.id) ?? {}) }
  if (d.choices) {
    d.choices = pin.multiple
      ? d.choices.filter(id => pin.options?.some(o => o.id === id)).slice(0, pin.maxChoices)
      : undefined
  }
  return d
}

// Saves what the user typed as drafts, once a poll tick after the typing (docs/contracts.md section 4: debounced).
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
    // (sameButDrafts), so the board the pane holds may carry an older draft.
    await write($, empty ? 'DELETE' : 'PUT', `${pinPath(pin)}/draft`, empty ? undefined : d)
  }
}

// Queues an answer for the pin with what the user typed, against the revision they typed it against
// (docs/contracts.md section 4). The core counts an answered pin as seen.
async function answer($: EngineInterface, pin: Pin, action: Action, extra: Partial<Answer> = {}) {
  const d = draftOf(pin)
  const body: Answer = { revision: d.revision ?? pin.revision, action }
  if (d.text) body.text = d.text
  if (pin.kind === 'task' && action === 'done' && d.output) body.output = d.output
  Object.assign(body, extra)
  live.dirty.delete(pin.id)
  if (await write($, 'PUT', `${pinPath(pin)}/answer`, body)) live.typed.delete(pin.id)
}

async function takeBack($: EngineInterface, pin: Pin) {
  await write($, 'DELETE', `${pinPath(pin)}/answer`)
}

// The pin an element of the pane belongs to: every key of a card starts with the pin ID.
const pinOf = (element: string | undefined) => element?.split('-')[0] ?? ''

// Reports a new or reworded pin seen once the user touched it (a press, typing, the focus ring): the pane can't tell
// which cards are in view, and a touched one is (docs/contracts.md section 4).
async function seen($: EngineInterface, element: string | undefined) {
  const pin = (await read($, boardData))?.pins.find(p => p.id === pinOf(element))
  if (pin && (pin.changed || pin.unseen) && !pin.answer) await write($, 'POST', `${pinPath(pin)}/seen`)
}

// Notes that the user did something in the pane, which starts the wait of the pins that left again. True when the
// element takes nothing: its pin left the board, or it is a field of a queued pin (Input has no read-only form).
async function touch($: EngineInterface, element: string | undefined, field = false): Promise<boolean> {
  live.touchedAt = await $.clock.now()
  const id = pinOf(element)
  if (live.gone.some(p => p.id === id)) return true
  return field && !!(await read($, boardData))?.pins.find(p => p.id === id)?.answer
}

async function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: PANE_TITLE })
}

// ---- The pane: the board drawn natively (docs/contracts.md section 6, The board, as far as the elements go) ----

type El = ElementTable
type Ctx = { el: El; folds: Folds; now: number; surface: string; gone: Set<string> }

// The coloured left edge that tells the kind.
const KIND_COLOR: Record<Pin['kind'], string> = {
  decision: 'suggestion',
  question: 'permission',
  approval: 'success',
  task: 'warning',
  critical: 'error',
  status: 'inactive',
}

// The past tense of an action, shown on a queued pin in place of its icons.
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

// The summary, its lead-in before a colon in bold, then the markers and the age.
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

// The action icons of the kind, in the contract's order: the check (send, done, approve), reply, rephrase, then
// dismiss or reject; each a one-glyph Button whose label names it. Only a task has a reply icon: Enter in its field
// sends Done, where the field of the other kinds draws its own send.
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
      // The answer with text alone (can't do it, did something else); none beside a paste box, which has no field.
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

// Options: a click on one is the whole answer (a click on the queued one takes it back); with `multiple` a click
// ticks it into the draft, and Send queues the set.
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
    await write($, 'PUT', `${pinPath(pin)}/draft`, draftOf(current))
  }
  return (
    <Box flexDirection="column">
      {pin.options.map(o => {
        const on = picked.has(o.id)
        const mark = pin.multiple ? (on ? '☑ ' : '☐ ') : on ? '● ' : '○ '
        return (
          // The description below the button: a Button keeps its label on one line, so a long one ran off the pane.
          <Box key={`${pin.id}-opt-${o.id}-row`} flexDirection="column">
            <Button key={`${pin.id}-opt-${o.id}`} plain dimColor={!on && (full || !!queued)} onPress={() => press(o.id)}>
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
  // A queued pin keeps its fields, with what was sent, so the card keeps its height (docs/contracts.md section 6);
  // typing in them goes nowhere (touch).
  const d = pin.answer ?? draftOf(pin)
  const out = []
  if (pin.kind === 'task' && pin.command) {
    out.push(
      <Box flexDirection="column">
        <Code source={pin.command} language="sh" />
        {/* The terminal's code block has no copy control of its own; the others draw one. */}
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
  // The fields' submit label is ↵: the desktop app draws it as a button beside the field (an empty one too, as a blank
  // square), and the ✓ on the card already sends. Enter submits.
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

// The address a link opens outside: a `url`, an `issue` or `commit` given as an http(s) URL, and a `commit` as
// <owner>/<repo>@<sha> on GitHub. Undefined for every other target, which the pane copies: it opens no file and no
// other session (docs/contracts.md section 2).
function linkHref(l: Link): string | undefined {
  const target = l.target.trim()
  const commit = l.kind === 'commit' ? /^([\w.-]+)\/([\w.-]+)@([0-9a-f]{4,40})$/i.exec(target) : null
  if (commit) return `https://github.com/${commit[1]}/${commit[2]}/commit/${commit[3]}`
  return ['url', 'issue', 'commit'].includes(l.kind) && /^https?:\/\//i.test(target) ? target : undefined
}

// The row of links, the source of a relayed question and the toggles, then what the toggles unfold.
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
        // No surface element draws it here: the name and the size tell the user it is there.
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
  // A newer core may send a kind this pane doesn't know: no actions, options or fields, since no answer fits it.
  const known = pin.kind in KIND_COLOR
  return (
    // A card of its own, its border in the colour of the kind: the border tells the kind and keeps it apart from the
    // next card.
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
  // With the pins that left, each where it was: board order is the order of the pin IDs.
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

export const register: Register = (on, options) => {
  configure(options)

  on('session.start', async ($, e, next) => {
    // A session that Paseo runs has its board from the Paseo plugin: no core, tools, poll, command or prompt section.
    if (await $.env.get('PASEO_AGENT_ID')) {
      // what a session held before Paseo ran it outlives the reload
      if ((await read($, board)) !== null) await update($, board, () => null)
      if ((await read($, boardData)) !== null) await update($, boardData, () => null)
      return next(e)
    }
    if (options.port !== undefined && !validPort(options.port)) {
      $.ui.toast(`Pinboard: the setting Port takes a port from 0 to 65535; the core starts on ${DEFAULT_PORT}`)
    }
    // Without a core, or with one that doesn't answer MCP yet, poll looks again and registers the tools then.
    try {
      if (await ensure($)) await registerTools($).catch(() => {})
    } catch (err) {
      $.ui.toast(`Pinboard: no core: ${String(err).slice(0, 200)}`)
    }
    $.clock.every(1000, () => poll($))
    // Not /pinboard: that is the plugin's skill, /pinboard:pinboard, and the engine refuses a command of the
    // same name. A refusal costs the command alone, never the rest of the start.
    try {
      await $.command.register({ name: 'pinboard-pane', description: 'Show the pinboard of this session in a pane' })
    } catch (err) {
      $.ui.toast(`Pinboard: no /pinboard-pane command: ${String(err).slice(0, 200)}`)
    }
    return next(e)
  })

  on('command.run', { command: 'pinboard-pane' }, async $ => {
    // isPlaced says some surface draws the pane, not the one the command came from: the phone app draws none, and
    // still heard "opened" while the desktop app held it.
    const { isPlaced } = await openPane($)
    // Which apps draw this session's plugin UI at all: a phone that never attached to draw is not among them.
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
    if (data === null) return <el.Text dimColor>No board yet: the first pin of the agent makes one.</el.Text>
    const c: Ctx = {
      el,
      folds: await read($, folds),
      now: await $.clock.now(),
      surface: e.surface,
      gone: new Set(live.gone.map(p => p.id)),
    }
    return boardPane($, c, data, await read($, paneError), e.props.placement)
  })

  // What the user does in the pane: see touch and seen.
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

  // The server instructions of the core, which an MCP client would put in the system prompt. Where a guard plugin
  // sends prompt.compose on past this hook or drops the section, the skill pinboard:pinboard carries them.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!live.instructions) return composed
    const text = `# Pinboard\n\nThe instructions of the server behind the mcp__${PLUGIN}__ tools:\n\n${live.instructions}`
    return { sections: [...composed.sections, { id: `${PLUGIN}:instructions`, text, scope: 'session' as const }] }
  })

  // Serves the registered tools. At tool.call rather than tool.run, which hears a tool only by its exact name,
  // and the names come from the core at run time. Answering here skips the permission check, as a pinboard
  // the session was given needs none.
  on('tool.call', ($, e, next) => {
    const prefix = `mcp__${PLUGIN}__`
    const name = e.tool.startsWith(prefix) ? e.tool.slice(prefix.length) : ''
    const props = live.tools.get(name)
    if (!props) return next(e)
    const input = e as unknown as Record<string, unknown>
    const args = Object.fromEntries(Object.entries(input).filter(([k]) => props.has(k)))
    return callTool($, name, args)
  }).catch(() => ({ deny: 'the Pinboard core did not answer' }))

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
