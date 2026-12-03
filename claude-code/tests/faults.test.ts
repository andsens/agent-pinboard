import { expect, test } from 'claude-code/testing'

import { frame } from '../hooks/board/src/index'
import { NOW, STATE, call, engine, seconds, start, world } from './world'

// The engine misbehaving as the real one can: a write in place seen midway, a write that fails partway, a file
// left torn for good, another session that gets there first, and a core of 0.3.0 that comes back.

const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`
const ID = 'b-abc123'
const FILE = `${STATE}/boards/${ID}.json`
const CORE = 'http://127.0.0.1:41001'
const pin = (id: string, summary: string, more: Record<string, unknown> = {}) => ({
  id,
  kind: 'question',
  summary,
  from: { agent: 's1' },
  createdAt: iso(NOW - 60000),
  updatedAt: iso(NOW - 60000),
  revision: 1,
  ...more,
})
const board = (...pins: unknown[]) => ({ id: ID, owner: 's1', createdAt: iso(NOW - 60000), updatedAt: iso(NOW - 60000), pins })
const summaries = (b: { pins: Record<string, any>[] }) => b.pins.map(p => p.summary)
const aside = (w: ReturnType<typeof world>) => [...w.files.files.keys()].filter(p => p.startsWith(`${STATE}/torn/`))
const boardWrites = (w: ReturnType<typeof world>) => w.files.log.filter(l => l.includes('/boards/'))

/** Starts a session whose start may wait on the clock, and moves the clock past it. */
async function startOver($: Parameters<typeof start>[0], on: Parameters<typeof start>[1], w: ReturnType<typeof world>, secs = 2) {
  const clock = engine(on, w)
  const started = $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seconds(clock, secs)
  await started
  return clock
}

for (const [what, glimpses] of [
  ['empty, with the version of before and of after', [{ sees: 'empty' }, { sees: 'empty', moves: true }]],
  ['cut short while its version stays the same', [{ sees: 'short' }, { sees: 'short' }, { sees: 'short' }]],
  ['mixed of old and new, then moving on', [{ sees: 'mixed' }, { sees: 'mixed', moves: true }, { sees: 'short', moves: true }]],
] as const) {
  test(`a board seen midway through a write of another session, ${what}, is read again until it is whole`, async ($, on) => {
    const w = world()
    w.files.setBoard(board(pin('p1', 'One')))
    const clock = await start($, on, w)
    w.files.glimpses.set(FILE, glimpses.map(g => ({ ...g })))
    const pinned = call($, 'pin_status', { summary: 'Two' })
    await seconds(clock, 1)
    expect((await pinned).pin).toBe('p2')
    expect(summaries(w.files.board(ID))).toEqual(['One', 'Two'])
    expect(w.files.glimpses.get(FILE)).toEqual([])
  })
}

test('a write that fails partway is made again at the version it left, so the board is whole and the pin is there', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  await start($, on, w)
  w.files.failing.set(FILE, 2)
  const res = await call($, 'pin_status', { summary: 'Two' })
  expect(res.pin).toBe('p2')
  expect(summaries(w.files.board(ID))).toEqual(['One', 'Two'])
  expect(w.files.framed(FILE)).toBe(true)
  expect(boardWrites(w)).toEqual([`failed write ${FILE}`, `failed write ${FILE}`, `write ${FILE}`])
  expect(aside(w)).toEqual([])
})

test('a write that lands and fails all the same is not made again, so the pin is there once', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  await start($, on, w)
  w.files.landing.set(FILE, 1)
  const res = await call($, 'pin_status', { summary: 'Two' })
  expect(res.pin).toBe('p2')
  expect(summaries(w.files.board(ID))).toEqual(['One', 'Two'])
  expect(boardWrites(w)).toEqual([`landed and failed write ${FILE}`])
})

test('a write that fails while another session removes the board does not put the board back', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const clock = await start($, on, w)
  w.files.vanishing.set(FILE, 1)
  const pinned = call($, 'pin_status', { summary: 'Two' })
  await seconds(clock, 3)
  await pinned
  expect(w.files.log.filter(l => l.includes(FILE))).toEqual([`failed write ${FILE}`])
  expect([...w.files.files.values()].some(f => f.text.includes('"One"'))).toBe(false)
})

test('a write that keeps failing fails the call, and the file it left is not set aside while it is young', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const clock = await start($, on, w)
  w.files.failing.set(FILE, 100)
  const res = await call($, 'pin_status', { summary: 'Two' })
  expect(res.denied).toBe(true)
  expect(res.text).toContain('EIO')
  await seconds(clock, 10)
  expect(aside(w)).toEqual([])
  // once the disk takes writes again, the file is still torn: the next call fails on the read, and names it
  w.files.failing.clear()
  const pinned = call($, 'pin_status', { summary: 'Two' })
  await seconds(clock, 1)
  const again = await pinned
  expect(again.denied).toBe(true)
  expect(again.text).toContain(ID)
})

test('a marker left torn is set aside once, into a folder of its own, and a second start finds nothing to do', async ($, on) => {
  const w = world()
  const marker = `${STATE}/owners/0123456789abcdef`
  w.files.put(marker, frame('b-abc123').slice(0, 12))
  w.files.files.get(marker)!.mtimeMs = NOW - 120000
  const clock = await startOver($, on, w)
  const first = aside(w)
  expect(first.length).toBe(1)
  expect(first[0]!.startsWith(`${STATE}/torn/owners-0123456789abcdef-`)).toBe(true)
  expect(w.files.files.has(marker)).toBe(false)
  expect(w.toasts.length).toBe(1)

  const again = $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seconds(clock, 2)
  await again
  expect(aside(w)).toEqual(first)
  expect(w.toasts.length).toBe(1)
  expect((await call($, 'pin_status', { summary: 'x' })).pin).toBe('p1')
})

test('the file that names the configuration directory is never set aside: torn, it stays an error with its path', async ($, on) => {
  const w = world()
  const path = `${STATE}/config-dir`
  w.files.put(path, frame('/home/u/.claude').slice(0, 14))
  w.files.files.get(path)!.mtimeMs = NOW - 120000
  await startOver($, on, w)
  expect(w.files.files.has(path)).toBe(true)
  expect(aside(w)).toEqual([])
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toContain(path)
  expect(w.toasts[0]).toContain('never set aside')
  // it may be repaired while the session runs, so the tools stay and say why they can't answer
  expect(w.tools.length).toBe(12)
  expect(w.files.log).toEqual([])
})

test('a torn board file dated in the future is not set aside', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const whole = w.files.files.get(FILE)!.text
  w.files.put(FILE, whole.slice(0, 30))
  w.files.files.get(FILE)!.mtimeMs = NOW + 3600000
  const clock = await startOver($, on, w)
  await seconds(clock, 120)
  expect(aside(w)).toEqual([])
  expect(w.files.files.has(FILE)).toBe(true)
})

test('a torn board file another session set aside first reads as missing, with no error and no second notice', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const whole = w.files.files.get(FILE)!.text
  w.files.put(FILE, whole.slice(0, 30))
  w.files.files.get(FILE)!.mtimeMs = NOW - 120000
  w.files.taken.add(FILE)
  await startOver($, on, w)
  expect(w.toasts).toEqual([])
  expect(w.files.files.has(FILE)).toBe(false)
  expect((await call($, 'pin_status', { summary: 'Two' })).pin).toBe('p1')
})

test('a core of 0.3.0 that starts again beside open boards closes them until it is gone', async ($, on) => {
  const core = { id: 'core-2', version: '0.3.0', exits: true, live: true }
  const w = world()
  const clock = await start($, on, w)
  expect((await call($, 'pin_status', { summary: 'One' })).pin).toBe('p1')
  await seconds(clock, 1)
  expect(w.reqs).toEqual([])

  // a session that still runs the plugin of 0.3.0 started its core, which wrote its core.json
  w.cores.set(CORE, core)
  w.files.put(`${STATE}/core.json`, JSON.stringify({ url: CORE, pid: 7, version: '0.3.0', id: 'core-2' }))
  await seconds(clock, 1)
  expect(w.reqs).toContain(`POST ${CORE}/api/exit {"id":"core-2","version":"0.3.0"}`)
  const before = boardWrites(w).length
  const pinned = call($, 'pin_status', { summary: 'Two' })
  await seconds(clock, 2)
  // nothing is written while it may still write
  expect(boardWrites(w).length).toBe(before)
  await seconds(clock, 3)
  expect((await pinned).pin).toBe('p2')
  expect(w.toasts).toEqual([])
})

test('a core that accepts and gives no answer may still run: the boards stay closed and a toast says so', async ($, on) => {
  const w = world({ cores: new Map([[CORE, { id: 'core-1', version: '0.3.0', exits: true, live: true, silent: true }]]) })
  w.files.put(`${STATE}/core.json`, JSON.stringify({ url: CORE, pid: 7, version: '0.3.0', id: 'core-1' }))
  const clock = await start($, on, w)
  await seconds(clock, 8)
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toContain('gives no answer')
  expect(w.reqs.filter(r => r.startsWith('POST'))).toEqual([])
  expect((await call($, 'pin_status', { summary: 'x' })).denied).toBe(true)
  expect(boardWrites(w)).toEqual([])
})

test('a delivery whose confirmation fails is confirmed at a later poll', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One', { answer: { revision: 1, action: 'answer', text: 'yes', at: iso(NOW - 5000) } })))
  // the confirmation is the first write after the prompt went in
  w.onSubmit = () => w.files.failing.set(FILE, 100)
  const clock = await start($, on, w)
  await seconds(clock, 5)
  expect(w.prompts.length).toBe(1)
  w.files.failing.clear()
  // the write that failed left the file cut short: put back what the flush had written, as a repair would
  const flushed = { ...board(), flushed: [pin('p1', 'One')] }
  w.files.setBoard(flushed)
  expect(w.files.board<{ flushed?: unknown[] }>(ID).flushed?.length).toBe(1)
  await seconds(clock, 2)
  expect(w.files.board<{ flushed?: unknown[] }>(ID).flushed).toBe(undefined)
  expect(w.prompts.length).toBe(1)
})
