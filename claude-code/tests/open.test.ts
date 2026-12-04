import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { frame } from '../hooks/board/src/index'
import { CONFIG, NOW, STATE, call, seconds, start, world } from './world'

const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`

const band = async ($: Parameters<TestBody>[0]) => {
  const ui = await $.ui.mount({ plugin: 'pinboard', component: 'AbovePrompt', surface: 'desktop', props: {} as never })
  const found = (await ui.find({ type: 'Text', text: 'Pinboard' })) !== undefined
  await ui.unmount()
  return found
}

const boardOf = (id: string, owner: string, pins: unknown[] = []) => ({
  id,
  owner,
  createdAt: iso(NOW - 60000),
  updatedAt: iso(NOW - 60000),
  pins,
})

const pin = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  kind: 'question',
  summary: `Pin ${id}`,
  from: { agent: 's1' },
  createdAt: iso(NOW - 60000),
  updatedAt: iso(NOW - 60000),
  revision: 1,
  ...more,
})

const facts = { model: 'm', promptModel: 'm', surfaces: ['desktop' as const], tools: [], outputStyle: null, traits: [] }

test('an engine without conditional writes gets no tools and no instructions: one toast says to update, nothing is written', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  const w = world()
  w.files.old = true
  const clock = await start($, on, w)
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toContain('too old')
  expect(w.toasts[0]).toContain('2.1.334')
  expect(w.tools).toEqual([])
  expect(w.notes).toEqual([])
  expect((await $.prompt.compose(facts)).sections.map(s => s.id)).toEqual(['intro'])
  await seconds(clock, 60)
  expect(w.toasts.length).toBe(1)
  expect(w.files.log).toEqual([])
})

test('a state directory of another configuration directory is left alone: no tools, no instructions, and the toast names both', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  const w = world()
  w.files.put(`${STATE}/config-dir`, frame('/home/u/.claude-work'))
  const clock = await start($, on, w)
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toContain('/home/u/.claude-work')
  expect(w.toasts[0]).toContain(CONFIG)
  expect(w.tools).toEqual([])
  expect((await $.prompt.compose(facts)).sections.map(s => s.id)).toEqual(['intro'])
  await seconds(clock, 60)
  expect(w.toasts.length).toBe(1)
  expect(w.files.log).toEqual([])
})

test('a configuration directory that cannot be looked up closes the boards the same way', async ($, on) => {
  const w = world({ env: { XDG_STATE_HOME: '/state', HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cfg/gone' } })
  await start($, on, w)
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toContain('/cfg/gone')
  expect(w.tools).toEqual([])
  expect(w.files.log).toEqual([])
})

test('CLAUDE_CONFIG_DIR names the configuration directory, and a second start under it opens the boards again', async ($, on) => {
  const w = world({ env: { XDG_STATE_HOME: '/state', HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cfg/work' } })
  w.files.put('/cfg/work/settings.json', '{}')
  await start($, on, w)
  expect(w.files.text(`${STATE}/config-dir`)).toBe('/cfg/work')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect((await call($, 'pin_status', { summary: 'x' })).pin).toBe('p1')
  expect(w.toasts).toEqual([])
})

test('a session of a Paseo agent stands down: no tools, no rules, no command, no file, no request', async ($, on) => {
  const w = world({ env: { XDG_STATE_HOME: '/state', HOME: '/home/u', PASEO_AGENT_ID: 'agent-1' } })
  const clock = await start($, on, w)
  await seconds(clock, 60)
  expect(w.tools).toEqual([])
  expect(w.notes).toEqual([])
  expect(w.commands).toEqual([])
  expect(w.reqs).toEqual([])
  expect(w.toasts).toEqual([])
  expect(w.files.log).toEqual([])
})

test('a mistake of the agent comes back as the refusal of the library, and changes nothing', async ($, on) => {
  const w = world()
  await start($, on, w)
  const res = await call($, 'pin_decision', { summary: '' })
  expect(res.denied).toBe(true)
  expect(typeof res.error).toBe('string')
  expect(w.files.boards()).toEqual([])
})

test('a board another session claimed leaves the band within a second, and the next pin makes a new one', async ($, on) => {
  const w = world()
  const clock = await start($, on, w)
  const { board } = await call($, 'pin_decision', { summary: 'Which port?' })
  expect(typeof board).toBe('string')
  await seconds(clock, 1)
  expect(await band($)).toBe(true)

  // the other session writes the board with itself as the owner
  w.files.setBoard({ ...w.files.board(board), owner: 's2' })
  await seconds(clock, 1)
  expect(await band($)).toBe(false)

  // the marker of the first pin is young for 5 seconds, and a pin would wait for the board it names
  await seconds(clock, 6)
  const next = await call($, 'pin_status', { summary: 'On my own again' })
  expect(next.board).not.toBe(board)
  expect(w.files.board(board).owner).toBe('s2')
  await seconds(clock, 1)
  expect(await band($)).toBe(true)
})

test('a board another session handed over shows within 5 seconds, with its pins', async ($, on) => {
  const w = world()
  const clock = await start($, on, w)
  await seconds(clock, 1)
  expect(await band($)).toBe(false)
  w.files.setBoard(boardOf('b-given1', 's1', [pin('p1', { from: { agent: 's2' } })]))
  await seconds(clock, 6)
  expect(await band($)).toBe(true)
  expect((await call($, 'board_read')).board).toBe('b-given1')
})

test('an image goes onto the board by a copy, under the pin and its revision', async ($, on) => {
  const w = world()
  await start($, on, w)
  w.files.put('/work/shot.gif', `GIF89a${'x'.repeat(64)}`)
  const res = await call($, 'pin_approval', {
    summary: 'Ship this layout?',
    attachments: [{ name: 'shot.gif', type: 'image', path: '/work/shot.gif' }],
  })
  expect(res.pin).toBe('p1')
  expect(w.files.files.has(`${STATE}/boards/${res.board}/p1.0.r1`)).toBe(true)
  expect(w.files.board(res.board).pins[0]!.attachments[0].type).toBe('image')
})

test('an answer over 2,000 characters is handed over as a file the agent can read as it is', async ($, on) => {
  const w = world()
  const long = 'lorem ipsum '.repeat(250)
  w.files.setBoard(boardOf('b-long01', 's1', [pin('p1', { answer: { revision: 1, action: 'answer', text: long, at: iso(NOW - 1000) } })]))
  await start($, on, w)
  const res = await call($, 'board_take')
  const file = res.answers[0].file as string
  expect(file.startsWith(`${STATE}/answers/b-long01/`)).toBe(true)
  // no frame: the path goes to the agent
  expect(w.files.files.get(file)?.text.startsWith('#pinboard')).toBe(false)
  expect(w.files.files.get(file)?.text).toContain(long.trim())
})
