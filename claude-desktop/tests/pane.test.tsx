import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const NOW = Date.parse('2026-12-02T12:00:00Z')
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

type Req = { url: string; method: string; body?: string }

// The engine beneath the plugin, with a core that serves BOARD and records every request.
async function start(...[$, on]: Parameters<TestBody>) {
  const clock = mock.clock(on, { now: NOW })
  const reqs: Req[] = []
  const reply = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'pinboard-pane' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('mcp.call', () => ({ value: { isError: true, content: [] } }))
  on('http.fetch', (_, e) => {
    const method = e.init?.method ?? 'GET'
    const url = e.url.replace('http://127.0.0.1:48790', '')
    reqs.push({ url, method, body: typeof e.init?.body === 'string' ? e.init.body : undefined })
    if (url.startsWith('/mcp')) return reply(200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }))
    if (url === '/api/boards') {
      return reply(200, JSON.stringify({ boards: [{ id: BOARD.id, owner: 's1', name: BOARD.name, queued: 0, unseen: 0, updatedAt: T }] }))
    }
    if (url === `/api/boards/${BOARD.id}` && method === 'GET') return reply(200, JSON.stringify(BOARD))
    return reply(204)
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)
  return reqs
}

test('the pane draws the board, on the terminal and on desktop', async ($, on) => {
  await start($, on)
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
  const reqs = await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'p1-opt-pg' })
  const put = reqs.find(r => r.method === 'PUT' && r.url.endsWith('/pins/p1/answer'))
  expect(put).toBeDefined()
  expect(JSON.parse(put?.body ?? '{}')).toEqual({ revision: 1, action: 'answer', choice: 'pg' })
  await ui.unmount()
})

test('typed output goes with Done', async ($, on) => {
  const reqs = await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.input({ key: 'p2-output', text: 'switched', kind: 'change' })
  await ui.press({ key: 'p2-done' })
  const put = reqs.find(r => r.method === 'PUT' && r.url.endsWith('/pins/p2/answer'))
  expect(JSON.parse(put?.body ?? '{}')).toEqual({ revision: 1, action: 'done', output: 'switched' })
  await ui.unmount()
})
