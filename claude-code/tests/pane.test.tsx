import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import { start as begin, world } from './world'

// The pane against a mocked engine whose files are in memory: what the user does in it shows in the board file,
// which these tests read back.

const T = '2026-12-02T11:55:00Z'

const BOARD = {
  id: 'b-test01',
  owner: 's1',
  name: 'Pinboard mod',
  createdAt: T,
  updatedAt: T,
  pins: [
    {
      id: 'p1',
      kind: 'decision',
      summary: 'Database: which one for the cache?',
      options: [
        { id: 'pg', label: 'Postgres' },
        { id: 'redis', label: 'Redis', description: 'faster, one more service' },
      ],
      badge: 'blocker',
      from: { agent: 's1' },
      createdAt: T,
      updatedAt: T,
      revision: 1,
    },
    {
      id: 'p2',
      kind: 'task',
      summary: 'Rebuild the desktop',
      command: 'sudo nixos-rebuild switch',
      paste: true,
      from: { agent: 's1' },
      createdAt: T,
      updatedAt: T,
      revision: 1,
    },
    {
      id: 'p3',
      kind: 'status',
      summary: 'Tests: 41 of 60 done',
      from: { agent: 's1' },
      createdAt: T,
      updatedAt: T,
      revision: 3,
    },
  ],
}

const PANE = {
  plugin: 'pinboard',
  component: 'Pane',
  requestId: 'board',
  props: {
    title: 'Pinboard',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

type Pin = Record<string, unknown> & { id: string }

const pin = (id: string, kind: string, more: Record<string, unknown> = {}): Pin => ({
  id,
  kind,
  summary: `Pin ${id}`,
  from: { agent: 's1' },
  createdAt: T,
  updatedAt: T,
  revision: 1,
  ...more,
})

// The engine beneath the plugin, with the board of the session seeded with `pins` (BOARD without them). `set` puts
// other pins on the board file, as an update of the agent would, under a new `updatedAt`.
async function start($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], pins: readonly Pin[] = BOARD.pins) {
  const w = world()
  let n = 0
  const set = (next: readonly Pin[]) => w.files.setBoard({ ...BOARD, pins: next, updatedAt: `2026-12-02T11:56:0${++n}Z` })
  w.files.setBoard({ ...BOARD, pins })
  const clock = await begin($, on, w)
  await clock.advance(1000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // A pin of the board file as it is now.
  const pinOf = (id: string): Record<string, any> | undefined => w.files.board(BOARD.id).pins.find(p => p.id === id)
  return { w, clock, ui, set, pinOf, copied: w.copied }
}

test('the pane draws the board, on the terminal and on desktop', async ($, on) => {
  await (await start($, on)).ui.unmount()
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /which one for the cache/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /2 waiting/ })).toBeDefined()
    expect(await ui.find({ key: 'p1-opt-redis' })).toBeDefined()
    // Desktop's code block copies by itself; only the terminal gets the button.
    expect(await ui.find({ key: 'p2-copy' })).toEqual(surface === 'terminal' ? expect.anything() : undefined)
    expect(await ui.find({ key: 'p2-done' })).toBeDefined()
    expect(await ui.find({ key: 'clear-status' })).toBeDefined()
    await ui.unmount()
  }
})

test('a click on an option queues it as the answer', async ($, on) => {
  const { ui, pinOf } = await start($, on)
  await ui.press({ key: 'p1-opt-pg' })
  const answer = pinOf('p1')?.answer
  expect(answer).toMatchObject({ revision: 1, action: 'answer', choice: 'pg' })
  expect(answer.at).toBeDefined()
  await ui.unmount()
})

test('typed output goes with Done', async ($, on) => {
  const { ui, pinOf } = await start($, on)
  await ui.input({ key: 'p2-output', text: 'switched', kind: 'change' })
  await ui.press({ key: 'p2-done' })
  expect(pinOf('p2')?.answer).toMatchObject({ revision: 1, action: 'done', output: 'switched' })
  await ui.unmount()
})

test('an answer goes against the revision it was typed against', async ($, on) => {
  // The draft was typed against the wording before the update.
  const { ui, pinOf } = await start($, on, [pin('p1', 'approval', { revision: 2, draft: { revision: 1, text: 'looks fine' } })])
  await ui.press({ key: 'p1-approve' })
  expect(pinOf('p1')?.answer).toMatchObject({ revision: 1, action: 'approve', text: 'looks fine' })
  await ui.unmount()
})

test('typing makes the draft current', async ($, on) => {
  const { ui, clock, pinOf } = await start($, on, [pin('p1', 'approval', { revision: 2, draft: { revision: 1, text: 'looks fine' } })])
  await ui.input({ key: 'p1-text', text: 'looks fine now', kind: 'change' })
  await clock.advance(1000)
  expect(pinOf('p1')?.draft).toMatchObject({ revision: 2, text: 'looks fine now' })
  await ui.press({ key: 'p1-approve' })
  expect(pinOf('p1')?.answer).toMatchObject({ revision: 2, action: 'approve', text: 'looks fine now' })
  await ui.unmount()
})

test('ticks that an update took away are not sent', async ($, on) => {
  const options = ['a', 'b', 'c', 'd'].map(id => ({ id, label: id.toUpperCase() }))
  const { ui, clock, set, pinOf } = await start($, on, [pin('p1', 'decision', { multiple: true, options })])
  for (const id of ['a', 'c', 'b', 'd']) await ui.press({ key: `p1-opt-${id}` })
  // The agent drops option c and allows two; the board keeps the draft without c and without the tick past two.
  const update = { options: options.filter(o => o.id !== 'c'), maxChoices: 2, revision: 2, changed: true }
  set([pin('p1', 'decision', { multiple: true, ...update, draft: { revision: 1, choices: ['a', 'b'] } })])
  await clock.advance(1000)
  await ui.press({ key: 'p1-send' })
  expect(pinOf('p1')?.answer).toMatchObject({ revision: 1, action: 'answer', choices: ['a', 'b'] })
  await ui.unmount()
})

test('Enter on a task sends Done, the reply icon the text alone, and a paste box has neither', async ($, on) => {
  const { ui, pinOf } = await start($, on, [pin('p1', 'task'), pin('p2', 'task'), pin('p3', 'task', { paste: true })])
  await ui.input({ key: 'p1-text', text: 'ran it', kind: 'submit' })
  await ui.input({ key: 'p2-text', text: 'no access', kind: 'change' })
  await ui.press({ key: 'p2-reply' })
  expect(pinOf('p1')?.answer).toMatchObject({ revision: 1, action: 'done', text: 'ran it' })
  expect(pinOf('p2')?.answer).toMatchObject({ revision: 1, action: 'answer', text: 'no access' })
  expect(pinOf('p3')?.answer).toBeUndefined()
  expect(await ui.find({ key: 'p3-text' })).toBeUndefined()
  expect(await ui.find({ key: 'p3-reply' })).toBeUndefined()
  await ui.unmount()
})

test('a link opens what has an address and copies the rest', async ($, on) => {
  const links = [
    { kind: 'commit', target: 'acme/tool@0a1b2c3d' },
    { kind: 'issue', target: 'https://example.com/issues/7', label: 'The issue' },
    { kind: 'file', target: 'src/main.go:12' },
    { kind: 'issue', target: 'bd-12' },
  ]
  const { ui, copied } = await start($, on, [pin('p1', 'status', { links })])
  expect((await ui.find({ type: 'Link', text: 'acme/tool@0a1b2c3d' }))?.props.href).toBe('https://github.com/acme/tool/commit/0a1b2c3d')
  expect((await ui.find({ type: 'Link', text: 'The issue' }))?.props.href).toBe('https://example.com/issues/7')
  await ui.press({ key: 'p1-link-2' })
  await ui.press({ key: 'p1-link-3' })
  expect(copied).toEqual(['src/main.go:12', 'bd-12'])
  await ui.unmount()
})

test('a pin is reported seen when the user touches it, and no other pin with it', async ($, on) => {
  const { ui, pinOf } = await start($, on, [
    pin('p1', 'approval', { unseen: true }),
    pin('p2', 'question', { unseen: true, detail: 'More' }),
    pin('p3', 'question', { changed: true }),
  ])
  expect(pinOf('p1')?.unseen).toBe(true)
  await ui.press({ key: 'p1-approve' })
  await ui.press({ key: 'p2-fold-detail' })
  // p1 was answered, which counts as seen; p2 was touched; p3 was left alone.
  expect(pinOf('p1')).toMatchObject({ answer: { action: 'approve' } })
  expect(pinOf('p1')?.unseen).toBeFalsy()
  expect(pinOf('p2')?.unseen).toBeFalsy()
  expect(pinOf('p2')?.answer).toBeUndefined()
  expect(pinOf('p3')?.changed).toBe(true)
  await ui.unmount()
})

test('a queued pin keeps its fields, and typing in them goes nowhere', async ($, on) => {
  const answer = { revision: 1, action: 'done', output: 'switched', at: T }
  const { ui, clock, w, pinOf } = await start($, on, [pin('p1', 'task', { paste: true, warning: 'Check it', answer })])
  expect((await ui.find({ type: 'Input', key: 'p1-output' }))?.props.value).toBe('switched')
  expect(await ui.find({ type: 'Text', text: /Check it/ })).toBeDefined()
  const before = w.files.log.length
  await ui.input({ key: 'p1-output', text: 'more', kind: 'submit' })
  await clock.advance(1000)
  expect(w.files.log.length).toBe(before)
  expect(pinOf('p1')?.answer.output).toBe('switched')
  await ui.unmount()
})

test('a pin that left the board stays, inert, until the pane was left alone for 2 seconds', async ($, on) => {
  const stay = pin('p2', 'approval')
  const { ui, clock, set, w, pinOf } = await start($, on, [pin('p1', 'approval'), stay, pin('p3', 'status')])
  set([stay])
  await clock.advance(1000)
  // Both are still drawn, and a press on one does nothing.
  expect(await ui.find({ key: 'p1-approve' })).toBeDefined()
  expect(await ui.find({ key: 'p3-dismiss' })).toBeDefined()
  const before = w.files.log.length
  await ui.press({ key: 'p1-approve' })
  expect(w.files.log.length).toBe(before)
  expect(pinOf('p1')).toBeUndefined()
  // A press a second later starts the 2 seconds again.
  await clock.advance(1000)
  await ui.press({ key: 'p2-approve' })
  expect(pinOf('p2')?.answer).toMatchObject({ action: 'approve' })
  await clock.advance(1500)
  expect(await ui.find({ key: 'p1-approve' })).toBeDefined()
  await clock.advance(500)
  expect(await ui.find({ key: 'p1-approve' })).toBeUndefined()
  expect(await ui.find({ key: 'p3-dismiss' })).toBeUndefined()
  expect(await ui.find({ key: 'p2-back' })).toBeDefined()
  await ui.unmount()
})

test('a tick on a queued set takes the answer back and keeps its text in the draft', async ($, on) => {
  const options = ['a', 'b'].map(id => ({ id, label: id.toUpperCase() }))
  const answer = { revision: 1, action: 'answer', choices: ['a'], text: 'because', at: T }
  const { ui, pinOf } = await start($, on, [pin('p1', 'decision', { multiple: true, options, answer })])
  await ui.press({ key: 'p1-opt-b' })
  expect(pinOf('p1')?.answer).toBeUndefined()
  expect(pinOf('p1')?.draft).toMatchObject({ revision: 1, choices: ['a', 'b'], text: 'because' })
  await ui.unmount()
})

test('a pin of a kind the pane does not know takes no answer and says so', async ($, on) => {
  const { ui } = await start($, on, [pin('p1', 'note')])
  expect(await ui.find({ type: 'Text', text: /Pin p1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /A "note" pin\. This version of the board doesn't know the kind and can't answer it\./ })).toBeDefined()
  expect(await ui.find({ key: 'p1-text' })).toBeUndefined()
  await ui.unmount()
})

test('a dismissed status pin leaves the board file', async ($, on) => {
  const { ui, clock, pinOf } = await start($, on)
  await ui.press({ key: 'p3-dismiss' })
  await clock.advance(1000)
  expect(pinOf('p3')).toBeUndefined()
  await ui.unmount()
})

test('a session that Paseo runs from here on drops the board the band and the pane held', async ($, on) => {
  const { ui, w } = await start($, on)
  const band = { plugin: 'pinboard', component: 'AbovePrompt', surface: 'desktop', props: {} } as never
  expect(await (await $.ui.mount(band)).find({ type: 'Text', text: 'Pinboard' })).toBeDefined()
  await ui.unmount()
  // the atoms outlive the reload that a resume under Paseo is
  w.env.PASEO_AGENT_ID = 'agent-1'
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(await (await $.ui.mount({ ...PANE, surface: 'desktop' })).find({ type: 'Text', text: /No board yet/ })).toBeDefined()
  expect(await (await $.ui.mount(band)).find({ type: 'Text', text: 'Pinboard' })).toBeUndefined()
})
