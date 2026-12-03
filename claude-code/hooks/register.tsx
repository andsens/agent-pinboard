import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register } from 'claude-code'

import type { Action, Answer, Board, BoardData, BoardView, Draft, Folds, Link, Pin } from '../types'
import { BoardError, Store, callTool, goJSON, instructions, toolDefinitions } from './board/src/index'
import type { AnswerOut, ReplyInput, Storage } from './board/src/index'
import { Closed, claimState, configDir, coreStamp, stateHome, stopLeftoverCore } from './state'
import { fsStorage, versioned } from './storage'

// Delivery waits this long after the last answer change (docs/contracts.md section 7).
const QUIET_MS = 3000
// How long to wait after a failed send, and after the boards could not be opened.
const RETRY_MS = 30000
// A session without a board looks for one this often: another session may hand it one (a transfer), and finding
// the board of an agent can mean reading every board.
const LOOKUP_MS = 5000
// A pin that left the board stays drawn until the pane has had no press, typing, focus change or scroll for this long
// (docs/contracts.md section 6).
const LINGER_MS = 2000
const PLUGIN = 'pinboard'
// The tools as the session sees them: registered under this plugin, as mcp__pinboard__<tool>.
const PREFIX = `mcp__${PLUGIN}__`
// The board is named after the session title (docs/contracts.md section 7), read this often; failed name writes
// wait from NAME_BACKOFF_MIN_MS, doubling up to NAME_BACKOFF_MAX_MS, as the Paseo plugin does.
const TITLE_MS = 10000
const NAME_BACKOFF_MIN_MS = 5000
const NAME_BACKOFF_MAX_MS = 300000
const BOARD_NAME_MAX = 60
// What the session is told when its Claude Code has no conditional writes.
const TOO_OLD =
  'this Claude Code is too old to keep the boards: Pinboard needs file writes on a condition, which came with 2.1.334. Update Claude Code'

// The tools of the board library, each with the names of the properties of its input schema: tool.call mixes
// engine fields (tool_use_id, the agent loop) into the input.
const TOOLS = toolDefinitions(PREFIX)
// The instructions for a session, handed to the model as a note (brief) and kept as the skill pinboard:pinboard.
const RULES = `# Pinboard\n\n${instructions(PREFIX)}`
const PROPS = new Map(TOOLS.map(t => [t.name as string, new Set(Object.keys((t.inputSchema as { properties?: object }).properties ?? {}))]))

const board = atom({ plugin: 'pinboard', key: 'board' } as const, null as BoardView)
// The board the pane draws, and what it has unfolded. Change a tag when the shape of its value changes: it declines
// what an earlier version stored, which outlives a reload.
const boardData = atom({ plugin: 'pinboard', key: 'boardData' } as const, null as BoardData, { shape: 'board-1' })
const folds = atom({ plugin: 'pinboard', key: 'folds' } as const, {} as Folds, { shape: 'folds-1' })
const paneError = atom({ plugin: 'pinboard', key: 'error' } as const, '')
// The sessions handed the rules already: a reload runs session.start again and must not hand them twice.
const noted = atom({ plugin: 'pinboard', key: 'noted' } as const, [] as string[])

// The pane that draws the board natively, beside the chat.
const PANE = 'board'
const PANE_TITLE = 'Pinboard'

type McpContent = { type: string; text?: string }
/** The answers of a flush, as the store takes them back. */
type Flushed = Pick<AnswerOut, 'pin' | 'revision' | 'file'>[]

// Module state: starts over on a reload, which is fine, since everything is read again from the state directory.
const live = {
  // A session that Paseo runs: its board comes from the Paseo plugin, and this one does nothing.
  off: false,
  // The store on the state directory of this plugin, once it could be opened; the open that runs; when the next
  // one may be tried after one failed.
  store: undefined as Store | undefined,
  opening: undefined as Promise<Store | undefined> | undefined,
  openAt: 0,
  // Where the boards are, once the session was found fit to use them (ground); why it never will be, when so;
  // and what `core.json` looked like when the store opened (coreStarted).
  ground: undefined as { state: string; sep: string; storage: Storage } | undefined,
  closed: '',
  coreStamp: 0,
  // A board whose delivery went through and is not confirmed yet: the confirmation failed and is made again.
  confirm: '',
  // Why the last open failed, as the toast said it; empty once the store is open (tell).
  failure: '',
  // The session whose board the state below belongs to; it changes without a session.start (/clear, a resume).
  sessionId: '',
  // The board of this session, empty while it has none or it is not known; whether to look for it at the next
  // poll, and when to look again otherwise.
  boardId: '',
  lookup: true,
  lookupAt: 0,
  // The main loop runs a turn: answers wait.
  busy: false,
  sending: false,
  polling: false,
  retryAt: 0,
  // The answers of a flush whose send failed and that the store didn't take back yet. Nothing is flushed while they
  // wait: a flush that takes something replaces what the board keeps for the unflush (docs/contracts.md section 4).
  unflush: undefined as { board: string; answers: Flushed } | undefined,
  lastQueued: 0,
  queuedChangedAt: 0,
  // When to read the session title again, and the wait after a failed name write.
  titleAt: 0,
  nameBackoff: 0,
  // What the user typed in the pane and the board doesn't have yet, by pin ID; the poll saves it as the draft.
  typed: new Map<string, Partial<Draft>>(),
  dirty: new Set<string>(),
  // Pins that left the board and are still drawn, the time of the last thing the user did in the pane, and whether
  // the wait for LINGER_MS without any runs.
  gone: [] as Pin[],
  touchedAt: 0,
  lingering: false,
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

// The time of the engine, for the store, which asks without waiting: what the engine said last, plus the time gone
// by since. The engine is asked again at every poll, tool call and change, and after every pause of the store.
const clock = { at: 0, read: 0 }
async function sync($: EngineInterface): Promise<number> {
  clock.at = await $.clock.now()
  clock.read = Date.now()
  return clock.at
}
const time = () => clock.at + (Date.now() - clock.read)

// The board name for a session title, as the Paseo plugin makes it: one line, at most BOARD_NAME_MAX characters,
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

// Says why the boards could not be opened: once, until the reason changes or they are open, since the open is tried
// again every RETRY_MS.
function tell($: EngineInterface, text: string) {
  if (text !== live.failure) $.ui.toast(`Pinboard: ${text}`)
  live.failure = text
}

// Finds the state directory and makes sure this session may use it: the engine has conditional writes, and the
// directory belongs to the configuration directory the session runs under. Quick, with no waiting, so a start
// awaits it. Throws `Closed` for what stays so while the session runs, and any other error for what may pass.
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

// Opens the store on the state directory, once, when a core of an earlier version is gone from it. Undefined while
// that fails, after a toast saying why; the next try waits RETRY_MS. No hook of a start waits for it: stopping a
// core takes seconds.
async function open($: EngineInterface): Promise<Store | undefined> {
  if (live.store) return live.store
  if (live.closed !== '') return undefined
  if (live.opening) return live.opening
  if ((await sync($)) < live.openAt) return undefined
  live.opening = (async () => {
    try {
      const { state, sep, storage } = await ground($)
      // read before the stop: a core that starts after it shows as another stamp at the next poll
      live.coreStamp = await coreStamp($, state, sep)
      const stopped = await stopLeftoverCore($, state, sep)
      if (stopped !== null) $.ui.log(`pinboard: ${stopped}`, { to: 'debug' })
      live.store = await Store.open(storage, state, {
        sep,
        // the clock of the engine
        clock: time,
        now: () => `${new Date(time()).toISOString().slice(0, 19)}Z`,
        sleep: async ms => {
          await $.clock.sleep(ms)
          await sync($)
        },
        log: line => $.ui.log(line, { to: 'debug' }),
        // a change of this session: the next poll looks for the board at once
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

// A session that still runs the plugin of 0.3.0 starts its core again when it finds none, and that core writes
// boards with no condition. It writes `core.json` anew when it starts, so a file that changed since the open closes
// the boards here, and the next open stops that core first.
async function coreStarted($: EngineInterface): Promise<boolean> {
  if (!live.store || !live.ground) return false
  if ((await coreStamp($, live.ground.state, live.ground.sep)) === live.coreStamp) return false
  live.store = undefined
  live.openAt = 0
  return true
}

// The board of this session, read from the state directory: the one it had at the last poll while it still owns
// it, else the one the store finds for it, looked for at most every LOOKUP_MS. Another session may take the board
// (a claim) or hand one over (a transfer), which only a read shows. Null while the session owns none.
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

// What the band shows of a board: the pins with a queued answer, and those without one that are new or reworded
// and not yet seen, counted as the board list of the store counts them. `answeredAt` is the newest queued answer.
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

// Hands the model the rules once per session, as a note in its conversation: a user row the model reads before its
// next request and the person does not see as typed. Not a prompt.compose section: wherever the built-in guard
// plugin sec-default is seated (managed settings, Team and Enterprise organizations) it sends prompt hooks past every
// plugin a person installs, with a skipped-hook notice each time, while a note of such a plugin goes through. A
// compaction may summarise the note away; the skill pinboard:pinboard carries the same text.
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
      // After a /clear the conversation starts empty: the rules go again. The first tick finds the session that
      // session.start handed them to.
      if (live.sessionId !== '') await brief($, sessionId)
      // What was typed and what lingers belong to the board of the session before, whose pin IDs the next board reuses.
      live.sessionId = sessionId
      live.boardId = ''
      live.lookup = true
      live.typed.clear()
      live.dirty.clear()
      live.gone = []
    }
    if (await coreStarted($)) $.ui.log('pinboard: core.json changed: a core of an earlier version may have started; the boards close until it is gone', { to: 'debug' })
    const store = live.store
    if (!store) {
      // not awaited: a core to stop takes seconds, and the next ticks find the store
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
    // A board that could not be read, or one that was busy: the next tick tries again.
    $.ui.log(`pinboard: ${reason(err)}`, { to: 'debug' })
  } finally {
    live.polling = false
  }
}

// Implicit Go: flush the queue and send it as one prompt, which starts a turn once the session is idle. Only the
// session that owns a board delivers it, so one process flushes a board at a time.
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
    // A refused prompt (a hook, a limit of the host) resolves with `drop`; only a failure of the call rejects.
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

// Confirms a delivery that went through, so that the board, once empty, can be let go in a claim again. A failure
// keeps the board for the next poll, unless the store turned it down: a board that is gone needs no confirmation.
async function confirm($: EngineInterface, store: Store, id: string) {
  try {
    await store.delivered(id)
    live.confirm = ''
  } catch (err) {
    live.confirm = err instanceof BoardError && err.status !== 409 ? '' : id
    $.ui.log(`pinboard: confirming the delivery: ${reason(err)}`, { to: 'debug' })
  }
}

// Puts the answers of a failed send back in the queue. A failure leaves them in live.unflush for the poll to try
// again, unless the store turned them down: a board that is gone has no queue to put them in, and answers the
// store refuses stay refused. A busy board is worth another try.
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

// Puts a board that was read into the atom the pane draws.
async function show($: EngineInterface, data: Board) {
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

// What the user does to the board of this session (docs/contracts.md section 6). An error goes to the pane's top
// line under the name of what was tried; a change that works clears it and reads the board again, so the pane shows
// what the store made of it.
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

// The draft of a pin as the pane holds it: what the board has, with what the user typed since on top. Its revision is
// that of the wording the user last typed or ticked against. Ticks an update of the pin took away are left out, as the
// store leaves them out of the draft it keeps (docs/contracts.md section 4).
function draftOf(pin: Pin): Draft {
  const d: Draft = { ...(pin.draft ?? {}), ...(live.typed.get(pin.id) ?? {}) }
  if (d.choices) {
    d.choices = pin.multiple
      ? d.choices.filter(id => pin.options?.some(o => o.id === id)).slice(0, pin.maxChoices)
      : undefined
  }
  return d
}

// Stores a draft, or drops it when nothing is left in it.
const saveDraft = ($: EngineInterface, pin: Pin, d: Draft, empty = false) =>
  write($, `the draft of ${pin.id}`, (store, id) => (empty ? store.deleteDraft(id, pin.id) : store.putDraft(id, pin.id, d as ReplyInput)))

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
    await saveDraft($, pin, d, empty)
  }
}

// Queues an answer for the pin with what the user typed, against the revision they typed it against
// (docs/contracts.md section 4). The store counts an answered pin as seen.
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

// The pin an element of the pane belongs to: every key of a card starts with the pin ID.
const pinOf = (element: string | undefined) => element?.split('-')[0] ?? ''

// Reports a new or reworded pin seen once the user touched it (a press, typing, the focus ring): the pane can't tell
// which cards are in view, and a touched one is (docs/contracts.md section 4).
async function seen($: EngineInterface, element: string | undefined) {
  const pin = (await read($, boardData))?.pins.find(p => p.id === pinOf(element))
  if (pin && (pin.changed || pin.unseen) && !pin.answer) await write($, `marking ${pin.id} seen`, (store, id) => store.seen(id, pin.id))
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
    await saveDraft($, current, draftOf(current))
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
  // A newer version may store a kind this pane doesn't know: no actions, options or fields, since no answer fits it.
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


export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    // A session that Paseo runs has its board from the Paseo plugin: no store, tools, poll, command or prompt section.
    if (await $.env.get('PASEO_AGENT_ID')) {
      live.off = true
      // what a session held before Paseo ran it outlives the reload
      if ((await read($, board)) !== null) await update($, board, () => null)
      if ((await read($, boardData)) !== null) await update($, boardData, () => null)
      return next(e)
    }
    live.off = false
    // What will not change while the session runs (an engine without conditional writes, boards of another
    // configuration directory) leaves the session without tools: every call would be refused.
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
    // not awaited: a core of an earlier version to stop takes seconds, and a tool call waits for the store itself
    void open($)
    $.clock.every(1000, () => poll($))
    // Not /pinboard: that is the plugin's skill, /pinboard:pinboard, and the engine refuses a command of the
    // same name. A refusal costs the command alone, never the rest of the start.
    try {
      await $.command.register({ name: 'pinboard-pane', description: 'Show the pinboard of this session in a pane' })
    } catch (err) {
      $.ui.toast(`Pinboard: no /pinboard-pane command: ${reason(err).slice(0, 200)}`)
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

  // No prompt.compose hook: the rules reach the model as a note (brief).

  // Serves the registered tools from the board library, each call under the session ID as it is now: after /clear
  // or a resume the process goes on under another. At tool.call rather than tool.run, which hears a tool only by
  // its exact name. Answering here skips the permission check, as a pinboard the session was given needs none.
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
