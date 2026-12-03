import { expect, test } from 'claude-code/testing'

import { STATE, NOW, call, seconds, start, world } from './world'

// Delivery of the queue and the session ID that the tools and the board go by, against a mocked engine with its
// files in memory.

const ago = (ms: number) => new Date(NOW - ms).toISOString().slice(0, 19) + 'Z'

const pin = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  kind: 'question',
  summary: `Which ${id}?`,
  from: { agent: 's1' },
  createdAt: ago(60000),
  updatedAt: ago(60000),
  revision: 1,
  ...more,
})

const answered = (id: string, text = 'yes') => pin(id, { answer: { revision: 1, action: 'answer', text, at: ago(1000) } })

const board = (id: string, owner: string, pins: unknown[]) => ({ id, owner, name: id, createdAt: ago(60000), updatedAt: ago(60000), pins })

const path = (id: string) => `${STATE}/boards/${id}.json`

/** A world whose board b-one001, owned by s1, holds one answer that was given a second ago. */
const queued = (over: Parameters<typeof world>[0] = {}) => {
  const w = world(over)
  w.files.setBoard(board('b-one001', 's1', [answered('p1')]))
  return w
}

test('the queue goes as one prompt after 3 quiet seconds, and the next one waits for the turn to end', async ($, on) => {
  const w = queued()
  const clock = await start($, on, w)
  // The first poll sees the queue change; 3 seconds after it the board has been quiet for long enough.
  await seconds(clock, 3)
  expect(w.prompts).toEqual([])
  expect(w.files.board('b-one001').pins.map(p => p.id)).toEqual(['p1'])
  await seconds(clock, 1)
  expect(w.prompts.length).toBe(1)
  expect(w.prompts[0]).toContain('yes')
  // The answer left the board, and the delivery was confirmed.
  expect(w.files.board('b-one001').pins).toEqual([])
  expect(w.files.board<{ flushed?: unknown }>('b-one001').flushed).toBeUndefined()

  // The prompt started a turn: an answer queued meanwhile waits on the board.
  w.files.setBoard({ ...board('b-one001', 's1', [answered('p2', 'later')]), updatedAt: ago(500) })
  await seconds(clock, 10)
  expect(w.prompts.length).toBe(1)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await seconds(clock, 1)
  expect(w.prompts.length).toBe(2)
  expect(w.prompts[1]).toContain('later')
})

for (const submit of ['drop', 'fail'] as const) {
  test(`a prompt that ${submit === 'drop' ? 'the engine refuses' : 'fails'} puts the answers back and goes again after 30 seconds`, async ($, on) => {
    const w = queued({ submit })
    const clock = await start($, on, w)
    await seconds(clock, 4)
    expect(w.prompts.length).toBe(1)
    // The answer is back on the board, and nothing is kept for another unflush.
    expect(w.files.board('b-one001').pins[0]?.answer).toMatchObject({ action: 'answer', text: 'yes' })
    expect(w.files.board<{ flushed?: unknown[] }>('b-one001').flushed ?? []).toEqual([])
    await seconds(clock, 29)
    expect(w.prompts.length).toBe(1)
    w.submit = 'enter'
    await seconds(clock, 2)
    expect(w.prompts.length).toBe(2)
    expect(w.files.board('b-one001').pins).toEqual([])
  })
}

/** A list of the prompts the engine took that runs `act` at the moment one comes in. */
const watched = (act: () => void) => {
  class Prompts extends Array<string> {
    override push(...texts: string[]) {
      act()
      return super.push(...texts)
    }
  }
  return new Prompts()
}

test('a failed unflush is tried again every 30 seconds, and the board is not flushed before it worked', async ($, on) => {
  // Reads of the board come back torn from the moment the prompt is submitted, so the unflush fails and may be tried again.
  const w = queued({ submit: 'drop', prompts: watched(() => w.files.torn.set(path('b-one001'), 100000)) })
  const clock = await start($, on, w)
  await seconds(clock, 4)
  expect(w.prompts.length).toBe(1)
  // A new answer arrives on the board, which still keeps the answer of the first flush for the unflush.
  const kept = w.files.board<{ id: string; flushed?: unknown[] }>('b-one001')
  expect(kept.flushed?.length).toBe(1)
  w.files.setBoard({ ...kept, pins: [answered('p2', 'later')], updatedAt: ago(500) })
  w.submit = 'enter'
  // Nothing is flushed over the kept answer while the unflush has not worked.
  await seconds(clock, 25)
  expect(w.prompts.length).toBe(1)
  expect(w.files.board('b-one001').pins.map(p => p.id)).toEqual(['p2'])
  // The board is readable again: the unflush works at its next try, and the flush after it takes both answers.
  w.files.torn.delete(path('b-one001'))
  await seconds(clock, 10)
  expect(w.prompts.length).toBe(2)
  expect(w.prompts[1]).toContain('yes')
  expect(w.prompts[1]).toContain('later')
})

test('an unflush that the store turns down is not tried again', async ($, on) => {
  // The board file is gone when the unflush comes: the store answers 404, which is final.
  const w = queued({ submit: 'drop', prompts: watched(() => w.files.files.delete(path('b-one001'))) })
  const clock = await start($, on, w)
  await seconds(clock, 4)
  expect(w.prompts.length).toBe(1)
  // A new board with an answer goes after the pause of the failed send, with no unflush waiting before it.
  w.files.setBoard(board('b-two002', 's1', [answered('p9', 'second')]))
  w.submit = 'enter'
  await seconds(clock, 35)
  expect(w.prompts.length).toBe(2)
  expect(w.prompts[1]).toContain('second')
})

test('the rules go to the model as one note at the start, not in the system prompt, and a reload does not hand them twice', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  const facts = { model: 'm', promptModel: 'm', surfaces: ['desktop' as const], tools: [], outputStyle: null, traits: [] }
  const w = world()
  const clock = await start($, on, w)
  expect(w.notes.length).toBe(1)
  expect(w.notes[0]).toMatch(/^# Pinboard\n\n/)
  expect(w.notes[0]).toContain('mcp__pinboard__pin_task')
  const { sections } = await $.prompt.compose(facts)
  expect(sections.map(s => s.id)).toEqual(['intro'])
  // A reload runs session.start again in the same session.
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seconds(clock, 3)
  expect(w.notes.length).toBe(1)
  expect(w.toasts).toEqual([])
})

test('after a /clear the conversation of the new session ID gets the rules again', async ($, on) => {
  const w = world()
  const clock = await start($, on, w)
  await seconds(clock, 1)
  expect(w.notes.length).toBe(1)
  w.session = 's2'
  await seconds(clock, 2)
  expect(w.notes.length).toBe(2)
  expect(w.notes[1]).toBe(w.notes[0])
})

test('a note the engine refuses is tried again at the next start, and costs nothing else', async ($, on) => {
  const w = world({ noteDeny: 'refused by policy' })
  const clock = await start($, on, w)
  expect(w.notes).toEqual([])
  expect(w.tools.length).toBeGreaterThan(0)
  expect(w.toasts).toEqual([])
  w.noteDeny = undefined
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await seconds(clock, 1)
  expect(w.notes.length).toBe(1)
})

test('after a /clear the tools and the board go by the new session ID', async ($, on) => {
  const w = world()
  w.files.setBoard(board('b-one001', 's1', [pin('p1', { unseen: true })]))
  const clock = await start($, on, w)
  await seconds(clock, 1)
  const band = { plugin: 'pinboard', component: 'AbovePrompt', surface: 'desktop', props: {} } as never
  expect(await (await $.ui.mount(band)).find({ type: 'Text', text: 'Pinboard' })).toBeDefined()
  expect(w.files.boards()).toEqual(['b-one001'])

  // The process goes on under another session ID, with no session.start.
  w.session = 's2'
  const res = await call($, 'pin_status', { summary: 'Building' })
  expect(res.denied).toBeUndefined()
  expect(w.files.boards().length).toBe(2)
  const second = w.files.board(res.board)
  expect(second.owner).toBe('s2')
  expect(second.pins.map(p => p.summary)).toEqual(['Building'])
  expect(w.files.board('b-one001').owner).toBe('s1')
  // The band shows the board of the new session.
  await seconds(clock, 1)
  const ui = await $.ui.mount(band)
  expect(await ui.find({ type: 'Text', text: 'Pinboard' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: ' ●' })).toBeUndefined()
})

test('what was typed on the board of one session is not saved on the board of the next', async ($, on) => {
  const w = world()
  w.files.setBoard(board('b-one001', 's1', [pin('p1')]))
  w.files.setBoard(board('b-two002', 's2', [pin('p1')]))
  const clock = await start($, on, w)
  await seconds(clock, 1)
  const props = { title: 'Pinboard', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as const
  const ui = await $.ui.mount({ plugin: 'pinboard', component: 'Pane', requestId: 'board', surface: 'desktop', props })
  await ui.input({ key: 'p1-text', text: 'the first one', kind: 'change' })
  w.session = 's2'
  await seconds(clock, 3)
  await ui.press({ key: 'p1-rephrase' })
  expect(w.files.board('b-two002').pins[0]?.answer).toMatchObject({ revision: 1, action: 'rephrase' })
  expect(w.files.board('b-two002').pins[0]?.answer.text).toBeUndefined()
  expect(w.files.board('b-two002').pins[0]?.draft).toBeUndefined()
  expect(JSON.stringify(w.files.board('b-one001'))).not.toContain('the first one')
  await ui.unmount()
})
