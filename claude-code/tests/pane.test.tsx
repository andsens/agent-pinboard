import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const NOW = Date.parse('2026-12-02T12:00:00Z')
const T = '2026-12-02T11:55:00Z'
const STATE = '/state/pinboard/claude-code'
const CORE = 'http://127.0.0.1:41001'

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

// The engine beneath the plugin, with a core that serves the board with `pins` (BOARD without them) and records every
// request. `core.set` puts other pins on the board, as an update or a flush would. `env` is read at every use.
async function start(
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  pins: readonly Pin[] = BOARD.pins,
  env: Record<string, string> = { XDG_STATE_HOME: '/state' },
) {
  const clock = mock.clock(on, { now: NOW })
  const reqs: Req[] = []
  const copied: string[] = []
  const core = {
    board: { ...BOARD, pins },
    set(next: readonly Pin[]) {
      core.board = { ...core.board, pins: next, updatedAt: `${core.board.updatedAt}+` }
    },
  }
  const reply = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })
  // The core.json of the state directory names the core, which is live.
  on('env.get', (_, e) => ({ value: env[e.name] }))
  on('env.set', () => ({ value: {} }))
  on('session.machine', () => ({
    value: { sysname: 'Linux', release: '6.18.0', machine: 'x86_64', packageManagers: [], runtimes: [] },
  }))
  on('fs.read', (_, e) => ({ value: JSON.stringify(e.path === `${STATE}/core.json` ? { url: CORE, pid: 1, version: '0.3.0', id: 'core-1' } : { name: 'pinboard' }) }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '0.3.0\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'pinboard-pane' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('mcp.call', () => ({ value: { isError: true, content: [] } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.copy', (_, e) => {
    copied.push(e.text)
    return { value: { isCopied: true } }
  })
  on('http.fetch', (_, e) => {
    const method = e.init?.method ?? 'GET'
    const url = e.url.replace(CORE, '')
    if (url === '/api/health') return reply(200, JSON.stringify({ name: 'pinboard', version: '0.3.0', state: STATE, id: 'core-1' }))
    reqs.push({ url, method, body: typeof e.init?.body === 'string' ? e.init.body : undefined })
    if (url.startsWith('/mcp')) return reply(200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }))
    if (url === '/api/boards') {
      const row = { id: BOARD.id, owner: 's1', name: BOARD.name, queued: 0, unseen: 0, updatedAt: core.board.updatedAt }
      return reply(200, JSON.stringify({ boards: [row] }))
    }
    if (url === `/api/boards/${BOARD.id}` && method === 'GET') return reply(200, JSON.stringify(core.board))
    // As the core does: an answer stays on the pin and counts as seen, like a pin reported seen.
    const [, id, part] = /\/pins\/([^/]+)\/(answer|seen)$/.exec(url) ?? []
    if (part === 'answer' && method === 'DELETE') {
      // A taken-back answer is the draft again.
      core.set(core.board.pins.map(({ answer, ...p }) => (p.id === id && answer ? { ...p, draft: { ...(answer as object), action: undefined } } : { ...p, ...(answer ? { answer } : {}) })))
    } else if (part) {
      const answer = part === 'answer' ? { answer: JSON.parse(String(e.init?.body)) as unknown } : {}
      core.set(core.board.pins.map(p => (p.id === id ? { ...p, ...answer, unseen: false, changed: false } : p)))
    }
    return reply(204)
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // The writes of the pane so far, as `METHOD path body`, without the board ID.
  const writes = () =>
    reqs.filter(r => r.method !== 'GET' && r.url.includes('/pins/')).map(r => `${r.method} ${r.url.replace(/^.*\/pins\//, '')} ${r.body ?? ''}`.trim())
  return { reqs, clock, core, copied, ui, writes }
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
  const { reqs, ui } = await start($, on)
  await ui.press({ key: 'p1-opt-pg' })
  const put = reqs.find(r => r.method === 'PUT' && r.url.endsWith('/pins/p1/answer'))
  expect(put).toBeDefined()
  expect(JSON.parse(put?.body ?? '{}')).toEqual({ revision: 1, action: 'answer', choice: 'pg' })
  await ui.unmount()
})

test('typed output goes with Done', async ($, on) => {
  const { reqs, ui } = await start($, on)
  await ui.input({ key: 'p2-output', text: 'switched', kind: 'change' })
  await ui.press({ key: 'p2-done' })
  const put = reqs.find(r => r.method === 'PUT' && r.url.endsWith('/pins/p2/answer'))
  expect(JSON.parse(put?.body ?? '{}')).toEqual({ revision: 1, action: 'done', output: 'switched' })
  await ui.unmount()
})

test('an answer goes against the revision it was typed against', async ($, on) => {
  // The draft was typed against the wording before the update.
  const { ui, writes } = await start($, on, [pin('p1', 'approval', { revision: 2, draft: { revision: 1, text: 'looks fine' } })])
  await ui.press({ key: 'p1-approve' })
  expect(writes()).toEqual(['PUT p1/answer {"revision":1,"action":"approve","text":"looks fine"}'])
  await ui.unmount()
})

test('typing makes the draft current', async ($, on) => {
  const { ui, clock, writes } = await start($, on, [pin('p1', 'approval', { revision: 2, draft: { revision: 1, text: 'looks fine' } })])
  await ui.input({ key: 'p1-text', text: 'looks fine now', kind: 'change' })
  await clock.advance(1000)
  await ui.press({ key: 'p1-approve' })
  expect(writes()).toEqual([
    'PUT p1/draft {"revision":2,"text":"looks fine now"}',
    'PUT p1/answer {"revision":2,"action":"approve","text":"looks fine now"}',
  ])
  await ui.unmount()
})

test('ticks that an update took away are not sent', async ($, on) => {
  const options = ['a', 'b', 'c', 'd'].map(id => ({ id, label: id.toUpperCase() }))
  const { ui, clock, core, writes } = await start($, on, [pin('p1', 'decision', { multiple: true, options })])
  for (const id of ['a', 'c', 'b', 'd']) await ui.press({ key: `p1-opt-${id}` })
  // The agent drops option c and allows two; the core drops c and the tick past two from the stored draft.
  const update = { options: options.filter(o => o.id !== 'c'), maxChoices: 2, revision: 2, changed: true }
  core.set([pin('p1', 'decision', { multiple: true, ...update, draft: { revision: 1, choices: ['a', 'b'] } })])
  await clock.advance(1000)
  await ui.press({ key: 'p1-send' })
  expect(writes().at(-1)).toBe('PUT p1/answer {"revision":1,"action":"answer","choices":["a","b"]}')
  await ui.unmount()
})

test('Enter on a task sends Done, the reply icon the text alone, and a paste box has neither', async ($, on) => {
  const { ui, writes } = await start($, on, [pin('p1', 'task'), pin('p2', 'task'), pin('p3', 'task', { paste: true })])
  await ui.input({ key: 'p1-text', text: 'ran it', kind: 'submit' })
  await ui.input({ key: 'p2-text', text: 'no access', kind: 'change' })
  await ui.press({ key: 'p2-reply' })
  expect(writes()).toEqual([
    'PUT p1/answer {"revision":1,"action":"done","text":"ran it"}',
    'PUT p2/answer {"revision":1,"action":"answer","text":"no access"}',
  ])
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
  const { ui, writes } = await start($, on, [
    pin('p1', 'approval', { unseen: true }),
    pin('p2', 'question', { unseen: true, detail: 'More' }),
    pin('p3', 'question', { changed: true }),
  ])
  await ui.press({ key: 'p1-approve' })
  await ui.press({ key: 'p2-fold-detail' })
  expect(writes()).toEqual(['PUT p1/answer {"revision":1,"action":"approve"}', 'POST p2/seen'])
  await ui.unmount()
})

test('a queued pin keeps its fields, and typing in them goes nowhere', async ($, on) => {
  const answer = { revision: 1, action: 'done', output: 'switched', at: T }
  const { ui, clock, writes } = await start($, on, [pin('p1', 'task', { paste: true, warning: 'Check it', answer })])
  expect((await ui.find({ type: 'Input', key: 'p1-output' }))?.props.value).toBe('switched')
  expect(await ui.find({ type: 'Text', text: /Check it/ })).toBeDefined()
  await ui.input({ key: 'p1-output', text: 'more', kind: 'submit' })
  await clock.advance(1000)
  expect(writes()).toEqual([])
  await ui.unmount()
})

test('a pin that left the board stays, inert, until the pane was left alone for 2 seconds', async ($, on) => {
  const stay = pin('p2', 'approval')
  const { ui, clock, core, writes } = await start($, on, [pin('p1', 'approval'), stay, pin('p3', 'status')])
  core.set([stay])
  await clock.advance(1000)
  // Both are still drawn, and a press on one does nothing.
  expect(await ui.find({ key: 'p1-approve' })).toBeDefined()
  expect(await ui.find({ key: 'p3-dismiss' })).toBeDefined()
  await ui.press({ key: 'p1-approve' })
  expect(writes()).toEqual([])
  // A press a second later starts the 2 seconds again.
  await clock.advance(1000)
  await ui.press({ key: 'p2-approve' })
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
  const answer = { revision: 1, action: 'answer', choices: ['a'], text: 'because' }
  const { ui, reqs, writes } = await start($, on, [pin('p1', 'decision', { multiple: true, options, answer })])
  await ui.press({ key: 'p1-opt-b' })
  expect(writes()[0]).toBe('DELETE p1/answer')
  expect(JSON.parse(reqs.find(r => r.method === 'PUT' && r.url.endsWith('/p1/draft'))?.body ?? '{}')).toEqual({
    revision: 1,
    choices: ['a', 'b'],
    text: 'because',
  })
  await ui.unmount()
})

test('a pin of a kind the pane does not know takes no answer and says so', async ($, on) => {
  const { ui } = await start($, on, [pin('p1', 'note')])
  expect(await ui.find({ type: 'Text', text: /Pin p1/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /A "note" pin\. This version of the board doesn't know the kind and can't answer it\./ })).toBeDefined()
  expect(await ui.find({ key: 'p1-text' })).toBeUndefined()
  await ui.unmount()
})

test('a session that Paseo runs from here on drops the board the band and the pane held', async ($, on) => {
  const env: Record<string, string> = { XDG_STATE_HOME: '/state' }
  const { ui } = await start($, on, BOARD.pins, env)
  const band = { plugin: 'pinboard', component: 'AbovePrompt', surface: 'desktop', props: {} } as const
  expect(await (await $.ui.mount(band)).find({ type: 'Text', text: 'Pinboard' })).toBeDefined()
  await ui.unmount()
  // the atoms outlive the reload that a resume under Paseo is
  env.PASEO_AGENT_ID = 'agent-1'
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  expect(await (await $.ui.mount({ ...PANE, surface: 'desktop' })).find({ type: 'Text', text: /No board yet/ })).toBeDefined()
  expect(await (await $.ui.mount(band)).find({ type: 'Text', text: 'Pinboard' })).toBeUndefined()
})
