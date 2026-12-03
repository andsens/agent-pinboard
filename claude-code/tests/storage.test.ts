import { expect, test } from 'claude-code/testing'

import { NOW, STATE, call, engine, seconds, start, world } from './world'

// The storage of the board library over the file calls of the engine, seen through the tools: reads that prove
// whole, writes on a condition, and files from before the frame.

const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`
const ID = 'b-abc123'
const FILE = `${STATE}/boards/${ID}.json`
const pin = (id: string, summary: string) => ({
  id,
  kind: 'status',
  summary,
  from: { agent: 's1' },
  createdAt: iso(NOW - 60000),
  updatedAt: iso(NOW - 60000),
  revision: 1,
})
const board = (...pins: unknown[]) => ({ id: ID, owner: 's1', createdAt: iso(NOW - 60000), updatedAt: iso(NOW - 60000), pins })
const summaries = (b: { pins: Record<string, any>[] }) => b.pins.map(p => p.summary)

test('a board file from before the frame is read as it is, and framed with the first change', async ($, on) => {
  const w = world()
  // as the core of an earlier version wrote it
  w.files.put(FILE, JSON.stringify(board(pin('p1', 'One')), null, 2))
  await start($, on, w)
  expect(w.files.framed(FILE)).toBe(false)
  expect((await call($, 'pin_status', { summary: 'Two' })).board).toBe(ID)
  expect(summaries(w.files.board(ID))).toEqual(['One', 'Two'])
  expect(w.files.framed(FILE)).toBe(true)
})

test('a read that comes back cut short is made again until the text is whole', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const clock = await start($, on, w)
  w.files.torn.set(FILE, 3)
  const pinned = call($, 'pin_status', { summary: 'Two' })
  await seconds(clock, 1)
  expect((await pinned).pin).toBe('p2')
  expect(summaries(w.files.board(ID))).toEqual(['One', 'Two'])
})

test('a board file cut short less than a minute ago fails the call with the path, and no second board is made', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const whole = w.files.files.get(FILE)!.text
  w.files.put(FILE, whole.slice(0, whole.length - 10))
  const clock = engine(on, w)
  const started = $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seconds(clock, 2)
  await started
  const pinned = call($, 'pin_status', { summary: 'Two' })
  await seconds(clock, 2)
  const res = await pinned
  expect(res.denied).toBe(true)
  expect(res.text).toContain(ID)
  expect(w.files.boards()).toEqual([ID])
  expect(w.files.log.filter(l => l.includes('/boards/'))).toEqual([])
})

test('a write that lost to another session starts over from the read, so neither change is lost', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const clock = await start($, on, w)
  // the other session adds a pin between the read and the write of this one
  w.files.before = path => {
    if (path === FILE) w.files.setBoard(board(pin('p1', 'One'), pin('p2', 'Theirs')))
    else w.files.before = undefined
  }
  const pinned = call($, 'pin_status', { summary: 'Ours' })
  await seconds(clock, 1)
  expect((await pinned).pin).toBe('p3')
  expect(summaries(w.files.board(ID))).toEqual(['One', 'Theirs', 'Ours'])
  expect(w.files.log.filter(l => l === `refused write ${FILE}`).length).toBe(1)
})

test('a board file that was left cut short over a minute ago is set aside, said once, and the session pins on a new board', async ($, on) => {
  const w = world()
  w.files.setBoard(board(pin('p1', 'One')))
  const whole = w.files.files.get(FILE)!.text
  w.files.put(FILE, whole.slice(0, whole.length - 10))
  w.files.files.get(FILE)!.mtimeMs = NOW - 61000
  const clock = engine(on, w)
  const started = $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seconds(clock, 2)
  await started
  const aside = [...w.files.files.keys()].filter(p => p.startsWith(`${STATE}/torn/`))
  expect(aside.length).toBe(1)
  expect(aside[0]!.startsWith(`${STATE}/torn/boards-${ID}.json-`)).toBe(true)
  // the bytes are kept as they were
  expect(w.files.files.get(aside[0]!)?.text).toBe(whole.slice(0, whole.length - 10))
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toContain(FILE)
  expect(w.toasts[0]).toContain(aside[0]!)

  const res = await call($, 'pin_status', { summary: 'Two' })
  expect(res.pin).toBe('p1')
  expect(res.board).not.toBe(ID)
  await seconds(clock, 60)
  expect(w.toasts.length).toBe(1)
  expect([...w.files.files.keys()].filter(p => p.startsWith(`${STATE}/torn/`))).toEqual(aside)
})
