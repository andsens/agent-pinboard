import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

// The bridge beneath the pane against a mocked engine and a fake core: delivery of the queue, the session ID the
// tools and the board go by.

const NOW = Date.parse('2026-12-02T12:00:00Z')
const STATE = '/state/pinboard/claude-code'
const CORE = 'http://127.0.0.1:41001'

type World = {
  session: string
  // The board list of the core, and what a flush hands over.
  boards: { id: string; owner: string; queued: number; unseen: number; updatedAt: string; answeredAt?: string; pins?: unknown[] }[]
  // What the engine makes of a submitted prompt: it enters, it is refused, or the call fails.
  submit: 'enter' | 'drop' | 'fail'
  // The status the core answers a flush and an unflush with.
  flush: number
  unflush: number
  // The core answers MCP, with these server instructions.
  mcp: boolean
  instructions: string
  prompts: string[]
  reqs: string[]
  runs: string[][]
  toasts: string[]
}

const world = (over: Partial<World> = {}): World => ({
  session: 's1',
  boards: [{ id: 'b-one', owner: 's1', queued: 1, unseen: 0, updatedAt: 'u1', answeredAt: new Date(NOW - 1000).toISOString() }],
  submit: 'enter',
  flush: 200,
  unflush: 200,
  mcp: true,
  instructions: 'Every ask goes on the board.',
  prompts: [],
  reqs: [],
  runs: [],
  toasts: [],
  ...over,
})

async function start($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], w: World) {
  const clock = mock.clock(on, { now: NOW })
  const reply = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })
  mock.env(on, { XDG_STATE_HOME: '/state' })
  on('env.set', () => ({ value: {} }))
  on('session.machine', () => ({
    value: { sysname: 'Linux', release: '6.18.0', machine: 'x86_64', packageManagers: [], runtimes: [] },
  }))
  on('session.id', () => ({ value: w.session }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'pinboard-pane' } }))
  on('mcp.call', () => ({ value: { isError: true, content: [] } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__pinboard__${e.name}` } }))
  on('turn.complete', () => ({ text: '' }))
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text ?? '')
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => {
    w.prompts.push(e.text)
    if (w.submit === 'fail') throw new Error('no session')
    return w.submit === 'drop' ? { drop: 'a hook refused it' } : { text: e.text }
  })
  // The core.json of the state directory names the core, and plugin.json no release.
  on('fs.read', (_, e) => ({ value: JSON.stringify(e.path === `${STATE}/core.json` ? { url: CORE, pid: 1, version: '0.3.0', id: 'core-1' } : { name: 'pinboard' }) }))
  on('process.run', (_, e) => {
    w.runs.push([...e.argv])
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('http.fetch', (_, e) => {
    // nothing listens elsewhere: the engine rejects
    if (!e.url.startsWith(CORE)) throw new Error(`$.http.fetch(${e.url}) failed: ECONNREFUSED`)
    const method = e.init?.method ?? 'GET'
    const url = e.url.slice(CORE.length)
    if (url === '/api/health') return reply(200, JSON.stringify({ name: 'pinboard', version: '0.3.0', state: STATE, id: 'core-1' }))
    if (url.startsWith('/mcp')) {
      w.reqs.push(`MCP ${url} ${(JSON.parse(String(e.init?.body)) as { method: string }).method}`)
      if (!w.mcp) throw new Error(`$.http.fetch(${e.url}) failed: ECONNREFUSED`)
      const tools = [{ name: 'pin_status', inputSchema: { type: 'object', properties: { summary: {} } } }]
      const result = { instructions: w.instructions, tools, content: [{ type: 'text', text: 'pinned' }] }
      return reply(200, JSON.stringify({ jsonrpc: '2.0', id: 1, result }))
    }
    if (url === '/api/boards') return reply(200, JSON.stringify({ boards: w.boards }))
    const board = w.boards.find(b => url.startsWith(`/api/boards/${b.id}`))
    if (method === 'GET') {
      w.reqs.push(`GET ${url}`)
      return reply(200, JSON.stringify({ id: board?.id, owner: board?.owner, createdAt: 'c', updatedAt: board?.updatedAt, pins: board?.pins ?? [] }))
    }
    w.reqs.push(`${method} ${url} ${typeof e.init?.body === 'string' ? e.init.body : ''}`.trim())
    if (url.endsWith('/flush') && board) {
      if (w.flush !== 200) return reply(w.flush)
      board.queued = 0
      return reply(200, JSON.stringify({ text: 'Answers from the pinboard', answers: [{ pin: 'p1' }] }))
    }
    if (url.endsWith('/unflush') && board) {
      if (w.unflush !== 200) return reply(w.unflush)
      board.queued = 1
      return reply(200, JSON.stringify({ restored: 1 }))
    }
    return reply(204)
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return clock
}

const seconds = async (clock: { advance: (ms: number) => Promise<void> }, n: number) => {
  for (let i = 0; i < n; i++) await clock.advance(1000)
}

test('the queue goes as one prompt after 3 quiet seconds, and the next one waits for the turn to end', async ($, on) => {
  const w = world()
  const clock = await start($, on, w)
  // The first poll sees the queue change; 3 seconds after it the board has been quiet for long enough.
  await seconds(clock, 3)
  expect(w.reqs.filter(r => r.includes('/flush'))).toEqual([])
  await seconds(clock, 1)
  expect(w.reqs.filter(r => r.includes('/flush'))).toEqual(['POST /api/boards/b-one/flush'])
  expect(w.prompts).toEqual(['Answers from the pinboard'])

  // The prompt started a turn: an answer queued meanwhile waits in the core.
  w.boards[0]!.queued = 1
  await seconds(clock, 10)
  expect(w.prompts.length).toBe(1)
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await seconds(clock, 1)
  expect(w.prompts.length).toBe(2)
  expect(w.reqs.some(r => r.includes('/unflush'))).toBe(false)
})

for (const submit of ['drop', 'fail'] as const) {
  test(`a prompt that ${submit === 'drop' ? 'the engine refuses' : 'fails'} puts the answers back and goes again after 30 seconds`, async ($, on) => {
    const w = world({ submit })
    const clock = await start($, on, w)
    await seconds(clock, 4)
    expect(w.prompts.length).toBe(1)
    expect(w.reqs.filter(r => r.includes('flush'))).toEqual([
      'POST /api/boards/b-one/flush',
      'POST /api/boards/b-one/unflush {"answers":[{"pin":"p1"}]}',
    ])
    await seconds(clock, 29)
    expect(w.prompts.length).toBe(1)
    w.submit = 'enter'
    await seconds(clock, 2)
    expect(w.prompts.length).toBe(2)
  })
}

test('a failed unflush is tried again every 30 seconds, and the board is not flushed before it worked', async ($, on) => {
  const w = world({ submit: 'drop', unflush: 500 })
  const clock = await start($, on, w)
  const flushes = () => w.reqs.filter(r => r.includes('flush')).map(r => r.split(' ')[1]!.replace(/^.*\//, ''))
  await seconds(clock, 4)
  expect(flushes()).toEqual(['flush', 'unflush'])
  // A new answer on the board waits: a flush that takes it would replace what the core kept for the unflush.
  w.boards[0]!.queued = 1
  w.submit = 'enter'
  await seconds(clock, 31)
  expect(flushes()).toEqual(['flush', 'unflush', 'unflush'])
  w.unflush = 200
  await seconds(clock, 35)
  expect(flushes()).toEqual(['flush', 'unflush', 'unflush', 'unflush', 'flush'])
  expect(w.prompts.length).toBe(2)
})

test('an unflush the core turns down with a 4xx is not tried again', async ($, on) => {
  const w = world({ submit: 'drop', unflush: 400 })
  const clock = await start($, on, w)
  const flushes = () => w.reqs.filter(r => r.includes('flush')).map(r => r.split(' ')[1]!.replace(/^.*\//, ''))
  await seconds(clock, 4)
  expect(flushes()).toEqual(['flush', 'unflush'])
  // The answers are dropped: the next answer on the board goes after the pause of the failed send.
  w.boards[0]!.queued = 1
  w.submit = 'enter'
  await seconds(clock, 35)
  expect(flushes()).toEqual(['flush', 'unflush', 'flush'])
  expect(w.prompts.length).toBe(2)
})

test('a failed flush is tried again after 30 seconds', async ($, on) => {
  const w = world({ flush: 500 })
  const clock = await start($, on, w)
  await seconds(clock, 20)
  expect(w.reqs.filter(r => r.includes('/flush')).length).toBe(1)
  w.flush = 200
  await seconds(clock, 15)
  expect(w.prompts.length).toBe(1)
})

test('the system prompt gets the instructions of the core once it answered, and no section before', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' as const }] }))
  const facts = { model: 'm', promptModel: 'm', surfaces: ['desktop' as const], tools: [], outputStyle: null, traits: [] }
  const w = world({ mcp: false, boards: [] })
  const clock = await start($, on, w)
  expect((await $.prompt.compose(facts)).sections.map(s => s.id)).toEqual(['intro'])

  w.mcp = true
  await seconds(clock, 1)
  const { sections } = await $.prompt.compose(facts)
  expect(sections.map(s => s.id)).toEqual(['intro', 'pinboard:instructions'])
  expect(sections[1]?.scope).toBe('session')
  expect(sections[1]?.text.endsWith(`\n\n${w.instructions}`)).toBe(true)
  expect(w.toasts).toEqual([])
})

test('after a /clear the tools and the board go by the new session ID', async ($, on) => {
  const w = world({
    boards: [
      { id: 'b-one', owner: 's1', queued: 0, unseen: 1, updatedAt: 'u1' },
      { id: 'b-two', owner: 's2', queued: 1, unseen: 0, updatedAt: 'u2', answeredAt: new Date(NOW - 60000).toISOString() },
    ],
  })
  const clock = await start($, on, w)
  await seconds(clock, 1)
  expect(w.reqs.filter(r => r.startsWith('GET'))).toEqual(['GET /api/boards/b-one'])

  // The process goes on under another session ID, with no session.start.
  w.session = 's2'
  w.reqs.length = 0
  await $.tool.call({ tool: 'mcp__pinboard__pin_status', tool_use_id: 'tu1', summary: 'Building' } as never)
  expect(w.reqs).toEqual(['MCP /mcp?agent=s2 tools/call'])
  // The board of s2 is read, and its queue, quiet for a minute, goes to the session 3 seconds after it was first seen.
  await seconds(clock, 4)
  expect(w.reqs.filter(r => !r.startsWith('MCP'))).toEqual(['GET /api/boards/b-two', 'POST /api/boards/b-two/flush'])
})

test('what was typed on the board of one session is not saved on the board of the next', async ($, on) => {
  const p1 = { id: 'p1', kind: 'question', summary: 'Which?', from: { agent: 's' }, createdAt: 'c', updatedAt: 'c', revision: 1 }
  const w = world({
    boards: [
      { id: 'b-one', owner: 's1', queued: 0, unseen: 0, updatedAt: 'u1', pins: [p1] },
      { id: 'b-two', owner: 's2', queued: 0, unseen: 0, updatedAt: 'u2', pins: [p1] },
    ],
  })
  const clock = await start($, on, w)
  await seconds(clock, 1)
  const props = { title: 'Pinboard', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } as const
  const ui = await $.ui.mount({ plugin: 'pinboard', component: 'Pane', requestId: 'board', surface: 'desktop', props })
  await ui.input({ key: 'p1-text', text: 'the first one', kind: 'change' })
  w.session = 's2'
  await seconds(clock, 3)
  await ui.press({ key: 'p1-rephrase' })
  expect(w.reqs.filter(r => r.includes('/pins/'))).toEqual(['PUT /api/boards/b-two/pins/p1/answer {"revision":1,"action":"rephrase"}'])
  await ui.unmount()
})
