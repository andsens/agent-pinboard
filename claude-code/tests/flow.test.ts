import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

// How the plugin comes by its core, against a mocked engine: the core.json of its state directory, the probe of the
// core it names, a start, a replace, and the session that leaves the board to Paseo.

const NOW = Date.parse('2026-12-02T12:00:00Z')
const STATE = '/state/pinboard/claude-code'
const FILE = `${STATE}/core.json`
const A = 'http://127.0.0.1:41001'
const B = 'http://127.0.0.1:41002'
const OLD = 'http://127.0.0.1:48790'
const serve = (port: number) => ['pinboard', 'serve', '--listen', `127.0.0.1:${port}`, '--state', STATE, '--detach']
// The arguments only: nothing here binds a port.
const SERVE = serve(48791)

// A program on a port: a core of a version, state directory and ID (`ID` unless given), one from before core.json
// (`old`), one that accepts and never answers (`hangs`), or another program (`name`).
type Program = { version?: string; state?: string; id?: string; name?: string; old?: boolean; hangs?: boolean }
const ID = 'core-1'
type Run = { exitCode: number; stdout?: string; stderr?: string }

type World = {
  env: Record<string, string>
  // The version in plugin.json, in a copy from a release.
  release?: string
  // What `pinboard --version` prints; undefined for a binary from before the flag, null where there is no binary.
  binary?: string | null
  // Whether the cache holds the core of the release; without it the download runs, and fails.
  cached: boolean
  // The files of the state directory, by path.
  files: Map<string, string>
  programs: Map<string, Program>
  // What a `serve --detach` does to the files and programs, and exits with.
  serve: (w: World) => Run
  // What happens between a probe and the exit that follows it.
  beforeExit?: (w: World) => void
  runs: string[][]
  // Every request but the board list: `METHOD url body`.
  reqs: string[]
  set: string[]
  tools: string[]
  commands: string[]
  toasts: string[]
}

// A null `id`: a file without one.
const coreFile = (url: string, version = '0.3.0', id: string | null = ID) => JSON.stringify({ url, pid: 4242, version, ...(id === null ? {} : { id }) })

/** A serve that brings up a core of `version` at `url` and writes its core.json. */
const serves = (url: string, version = '0.3.0') => (w: World): Run => {
  w.programs.set(url, { version })
  w.files.set(FILE, coreFile(url, version))
  return { exitCode: 0 }
}

const world = (over: Partial<World> = {}): World => ({
  env: { XDG_STATE_HOME: '/state', HOME: '/home/u' },
  binary: '0.3.0',
  cached: true,
  files: new Map(),
  programs: new Map(),
  serve: serves(A),
  runs: [],
  reqs: [],
  set: [],
  tools: [],
  commands: [],
  toasts: [],
  ...over,
})

/** A world whose core.json names a live core of `version` at A. */
const running = (version: string, over: Partial<World> = {}) =>
  world({ files: new Map([[FILE, coreFile(A, version)]]), programs: new Map([[A, { version }]]), ...over })

function engine(on: Parameters<TestBody>[1], w: World) {
  const clock = mock.clock(on, { now: NOW })
  const reply = (status: number, body?: unknown) => ({
    value: { status, ok: status >= 200 && status < 300, headers: {}, text: body === undefined ? '' : JSON.stringify(body) },
  })
  on('env.get', (_, e) => ({ value: w.env[e.name] }))
  on('env.set', (_, e) => {
    w.set.push(`${e.name}=${e.value}`)
    if (e.value !== undefined) w.env[e.name] = e.value
    return { value: {} }
  })
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.machine', () => ({
    value: { sysname: 'Linux', release: '6.18.0', machine: 'x86_64', packageManagers: [], runtimes: [] },
  }))
  on('command.register', (_, e) => {
    w.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('mcp.call', () => ({ value: { isError: true, content: [] } }))
  on('tool.register', (_, e) => {
    w.tools.push(e.name)
    return { value: { tool: `mcp__pinboard__${e.name}` } }
  })
  on('ui.toast', (_, e) => {
    w.toasts.push(e.text ?? '')
    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/.claude-plugin/plugin.json')) {
      return { value: JSON.stringify({ name: 'pinboard', ...(w.release ? { version: w.release } : {}) }) }
    }
    const text = w.files.get(e.path)
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('fs.exists', (_, e) => ({ value: w.cached && e.path.endsWith('/bin/pinboard') }))
  on('process.run', (_, e) => {
    w.runs.push([...e.argv])
    let run: Run = { exitCode: 1, stderr: 'unknown command' }
    if (w.binary === null) throw new Error(`$.process.run(${e.argv[0]}) failed: ENOENT`)
    if (e.argv[1] === '--version') run = w.binary === undefined ? { exitCode: 1, stderr: 'Usage:' } : { exitCode: 0, stdout: `${w.binary}\n` }
    if (e.argv[1] === 'serve') run = w.serve(w)
    return { value: { stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...run } }
  })
  on('http.fetch', (_, e) => {
    const [, base, path] = /^(http:\/\/[^/]+)(\/.*)$/.exec(e.url) ?? []
    const program = w.programs.get(base ?? '')
    const method = e.init?.method ?? 'GET'
    if (path !== '/api/boards' || base === OLD) w.reqs.push(`${method} ${e.url} ${typeof e.init?.body === 'string' ? e.init.body : ''}`.trim())
    // nothing listens: the engine rejects
    if (program === undefined) throw new Error(`$.http.fetch(${e.url}) failed: ECONNREFUSED`)
    if (program.hangs) return new Promise<never>(() => {})
    if (path === '/api/health') {
      if (program.old) return reply(204)
      return reply(200, { name: program.name ?? 'pinboard', version: program.version, state: program.state ?? STATE, id: program.id ?? ID })
    }
    if (program.name !== undefined) return reply(404)
    if (path === '/api/exit' && !program.old) {
      w.beforeExit?.(w)
      const program = w.programs.get(base!)!
      const { version, id } = JSON.parse(String(e.init?.body)) as { version: string; id: string }
      if (version !== program.version || id !== (program.id ?? ID)) return reply(409)
      w.programs.delete(base!)
      return reply(202)
    }
    if (path === '/api/boards') return reply(200, { boards: [] })
    if (path?.startsWith('/mcp')) {
      const tools = [{ name: `pin_${program.version?.replace(/\W/g, '_')}`, inputSchema: { type: 'object', properties: {} } }]
      return reply(200, { jsonrpc: '2.0', id: 1, result: { instructions: 'Pin it.', tools } })
    }
    return reply(404)
  })
  return clock
}

async function start($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], w: World) {
  const clock = engine(on, w)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return clock
}

const seconds = async (clock: { advance: (ms: number) => Promise<void> }, n: number) => {
  for (let i = 0; i < n; i++) await clock.advance(1000)
}

const serveRuns = (w: World) => w.runs.filter(argv => argv[1] === 'serve')

test('a live core in core.json is used: nothing starts, the tools register and PINBOARD_URL is set', async ($, on) => {
  const w = running('0.3.0')
  await start($, on, w)
  expect(serveRuns(w)).toEqual([])
  expect(w.reqs[0]).toBe(`GET ${A}/api/health`)
  expect(w.reqs.some(r => r.includes('/api/exit'))).toBe(false)
  expect(w.tools).toEqual(['pin_0_3_0'])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.commands).toEqual(['pinboard-pane'])
  expect(w.toasts).toEqual([])
})

test('without a core.json a core starts on port 48791 in the state directory of the plugin', async ($, on) => {
  const w = world()
  await start($, on, w)
  expect(serveRuns(w)).toEqual([SERVE])
  expect(w.tools).toEqual(['pin_0_3_0'])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.toasts).toEqual([])
})

for (const [what, program, file] of [
  ['nothing listens at', undefined],
  ['another program answers at', { name: 'grafana' }],
  ['a core with another ID, started since, answers at', { version: '0.3.0', id: 'core-2' }],
  ['the core.json has no ID, and a core answers at', { version: '0.3.0' }, coreFile(A, '0.3.0', null)],
] as const) {
  test(`a core starts when ${what} the URL in core.json`, async ($, on) => {
    const w = world({ files: new Map([[FILE, file ?? coreFile(A)]]), programs: new Map(program ? [[A, program]] : []), serve: serves(B) })
    await start($, on, w)
    expect(serveRuns(w)).toEqual([SERVE])
    expect(w.reqs.some(r => r.includes('/api/exit'))).toBe(false)
    expect(w.set).toEqual([`PINBOARD_URL=${B}`])
    expect(w.toasts).toEqual([])
  })
}

for (const [port, want] of [
  [41555, 41555],
  [0, 0],
] as const) {
  test(`the setting Port ${port} starts the core on 127.0.0.1:${want}`, { options: { port } }, async ($, on) => {
    const w = world()
    await start($, on, w)
    expect(serveRuns(w)).toEqual([serve(want)])
    expect(w.toasts).toEqual([])
  })
}

for (const port of [70000, -1, 80.5]) {
  test(`the setting Port ${port} is no port: a toast says so and the core starts on 48791`, { options: { port } }, async ($, on) => {
    const w = world()
    await start($, on, w)
    expect(w.toasts.length).toBe(1)
    expect(w.toasts[0]).toMatch(/the setting Port takes a port from 0 to 65535.*48791/)
    expect(serveRuns(w)).toEqual([SERVE])
  })
}

test('a live core on another port than the setting Port is used: the setting applies at the next start', { options: { port: 41555 } }, async ($, on) => {
  const w = running('0.3.0')
  const clock = await start($, on, w)
  expect(serveRuns(w)).toEqual([])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.toasts).toEqual([])
  w.programs.delete(A)
  w.serve = serves(B)
  await seconds(clock, 7)
  expect(serveRuns(w)).toEqual([serve(41555)])
})

test('a start on a port another program holds says so, with the port and the setting Port', async ($, on) => {
  const stderr = 'pinboard: the core exited (exit status 1):\npinboard: 127.0.0.1:48791 is taken by another program (address already in use); stop it or listen elsewhere with --listen\n'
  const w = world({ serve: () => ({ exitCode: 1, stderr }) })
  await start($, on, w)
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toMatch(/another program holds port 48791.*Port in \/plugin configure pinboard@pinboard.*address already in use.*--listen$/s)
})

test('a binary from before --version is not started: one toast names it and the setting Binary', { options: { binary: '/opt/pinboard' } }, async ($, on) => {
  const w = world({ binary: undefined })
  const clock = await start($, on, w)
  expect(serveRuns(w)).toEqual([])
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toMatch(/\/opt\/pinboard is older than this plugin needs.*Binary in \/plugin configure pinboard@pinboard/)
  await seconds(clock, 70)
  expect(serveRuns(w)).toEqual([])
  expect(w.toasts.length).toBe(1)
  // a newer binary in its place starts
  w.binary = '0.3.0'
  await seconds(clock, 35)
  expect(serveRuns(w).length).toBe(1)
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
})

test('a binary that is not there is reported by the start', async ($, on) => {
  const w = world({ binary: null })
  await start($, on, w)
  expect(w.toasts.length).toBe(1)
  expect(serveRuns(w).length).toBe(1)
  expect(w.toasts[0]).toMatch(/could not start pinboard: /)
})

test('a core.json that is no JSON counts as none', async ($, on) => {
  const w = world({ files: new Map([[FILE, '{"url": "http://127.0.0']]) })
  await start($, on, w)
  expect(serveRuns(w)).toEqual([SERVE])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
})

test('a core that gives no answer within 2 seconds counts as not live', async ($, on) => {
  const w = world({ files: new Map([[FILE, coreFile(A)]]), programs: new Map([[A, { hangs: true }]]), serve: serves(B) })
  const clock = engine(on, w)
  const started = $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.advance(1999)
  expect(w.runs).toEqual([])
  await clock.advance(1)
  await started
  expect(serveRuns(w)).toEqual([SERVE])
  expect(w.set).toEqual([`PINBOARD_URL=${B}`])
})

test('an older core is asked to exit with the version it gave, then the core of the plugin starts', async ($, on) => {
  const w = running('0.2.9', { serve: serves(B, '0.3.0') })
  w.serve = wd => {
    // the exit came first
    expect(wd.programs.has(A)).toBe(false)
    return serves(B, '0.3.0')(wd)
  }
  await start($, on, w)
  expect(w.reqs.filter(r => r.startsWith('POST'))[0]).toBe(`POST ${A}/api/exit {"version":"0.2.9","id":"core-1"}`)
  expect(serveRuns(w)).toEqual([SERVE])
  expect(w.set).toEqual([`PINBOARD_URL=${B}`])
  expect(w.tools).toEqual(['pin_0_3_0'])
  expect(w.toasts).toEqual([])
})

test('a copy from a release wants the core of its tag and asks no binary', async ($, on) => {
  const w = running('0.2.9', { release: '0.3.0', serve: serves(B, '0.3.0') })
  await start($, on, w)
  expect(w.runs.some(argv => argv[1] === '--version')).toBe(false)
  expect(w.reqs.filter(r => r.startsWith('POST'))[0]).toBe(`POST ${A}/api/exit {"version":"0.2.9","id":"core-1"}`)
  expect(serveRuns(w).length).toBe(1)
})

test('a copy from a release whose download fails keeps the older core: no exit, one toast', async ($, on) => {
  const w = running('0.2.9', { release: '0.3.0', cached: false })
  const clock = await start($, on, w)
  expect(w.reqs.some(r => r.includes('/api/exit'))).toBe(false)
  expect(serveRuns(w)).toEqual([])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.tools).toEqual(['pin_0_2_9'])
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toMatch(/no core of v0\.3\.0: .*Set Binary in \/plugin configure pinboard@pinboard/)
  await seconds(clock, 70)
  expect(w.programs.has(A)).toBe(true)
  expect(w.toasts.length).toBe(1)
})

test('a core that started since the probe refuses the exit by its ID and is used', async ($, on) => {
  const w = running('0.2.9', {
    // another session replaced the core meanwhile, at the same URL
    beforeExit: wd => {
      wd.programs.set(A, { version: '0.2.9', id: 'core-2' })
      wd.files.set(FILE, coreFile(A, '0.2.9', 'core-2'))
    },
    serve: () => ({ exitCode: 1, stderr: `pinboard: ${STATE} is served by the core at ${A} (pid 4243, version 0.2.9)` }),
  })
  await start($, on, w)
  expect(w.reqs.filter(r => r.includes('/api/exit'))).toEqual([`POST ${A}/api/exit {"version":"0.2.9","id":"core-1"}`])
  expect(w.programs.get(A)).toEqual({ version: '0.2.9', id: 'core-2' })
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.toasts).toEqual([])
})

test('the setting Binary is the core wanted, also in a copy from a release', { options: { binary: '/opt/pinboard' } }, async ($, on) => {
  // Binary is older than the release: the core it started stays
  const w = running('0.2.9', { release: '0.3.0', binary: '0.2.9' })
  await start($, on, w)
  expect(w.runs).toEqual([['/opt/pinboard', '--version']])
  expect(w.reqs.some(r => r.includes('/api/exit'))).toBe(false)
})

for (const [what, core, binary] of [
  ['a newer core', '0.4.0', '0.3.0'],
  ['a core of the same version', '0.3.0', '0.3.0'],
  ['a core beside a binary from before --version', '0.2.9', undefined],
  ['a core whose version is no version', '(devel)', '0.3.0'],
] as const) {
  test(`${what} is used as it is`, async ($, on) => {
    const w = running(core, { binary })
    await start($, on, w)
    expect(w.reqs.some(r => r.includes('/api/exit'))).toBe(false)
    expect(serveRuns(w)).toEqual([])
    expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  })
}

test('a start that lost the race for the state directory uses the core of the winner, without a toast', async ($, on) => {
  const w = world({
    serve: wd => {
      serves(B)(wd)
      return { exitCode: 1, stderr: `pinboard: ${STATE} is served by the core at ${B} (pid 4242, 0.3.0)` }
    },
  })
  await start($, on, w)
  expect(serveRuns(w).length).toBe(1)
  expect(w.set).toEqual([`PINBOARD_URL=${B}`])
  expect(w.tools).toEqual(['pin_0_3_0'])
  expect(w.toasts).toEqual([])
})

test('after a replace the core that runs is used whatever its version', async ($, on) => {
  // another session, of an older plugin, got its start in first
  const w = running('0.2.8', {
    serve: wd => {
      serves(B, '0.2.9')(wd)
      return { exitCode: 1, stderr: 'served by another core' }
    },
  })
  await start($, on, w)
  expect(w.reqs.filter(r => r.includes('/api/exit'))).toEqual([`POST ${A}/api/exit {"version":"0.2.8","id":"core-1"}`])
  expect(serveRuns(w).length).toBe(1)
  expect(w.set).toEqual([`PINBOARD_URL=${B}`])
})

test('a start that brings up no core says why, and the next one waits 30 seconds', async ($, on) => {
  const w = world({ serve: () => ({ exitCode: 1, stderr: 'pinboard: listen tcp 127.0.0.1:0: no ports left\n' }) })
  const clock = await start($, on, w)
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toMatch(/could not start pinboard: pinboard: listen tcp 127\.0\.0\.1:0: no ports left$/)
  expect(w.set).toEqual([])
  expect(w.tools).toEqual([])
  await seconds(clock, 29)
  expect(serveRuns(w).length).toBe(1)
  w.serve = serves(A)
  await seconds(clock, 6)
  expect(serveRuns(w).length).toBe(2)
  await seconds(clock, 1)
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.tools).toEqual(['pin_0_3_0'])
})

test('a start that fails the same way again says so once, and again when the reason changes or after a core ran', async ($, on) => {
  const taken = { exitCode: 1, stderr: 'pinboard: 127.0.0.1:48791 is taken by another program (address already in use)\n' }
  const w = world({ serve: () => taken })
  const clock = await start($, on, w)
  await seconds(clock, 70)
  expect(serveRuns(w).length).toBe(3)
  expect(w.toasts.length).toBe(1)
  w.serve = () => ({ exitCode: 1, stderr: 'pinboard: no ports left\n' })
  await seconds(clock, 65)
  expect(serveRuns(w).length).toBe(5)
  expect(w.toasts.length).toBe(2)
  expect(w.toasts[1]).toMatch(/no ports left$/)
  // a core, then none again, for the first reason
  w.serve = serves(A)
  await seconds(clock, 35)
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  w.programs.delete(A)
  w.serve = () => ({ exitCode: 1, stderr: 'pinboard: no ports left\n' })
  await seconds(clock, 70)
  expect(w.toasts.length).toBe(3)
  expect(w.toasts[2]).toBe(w.toasts[1])
})

test('a download that fails again at every start says so once', async ($, on) => {
  const w = world({ release: '0.3.0', cached: false })
  const clock = await start($, on, w)
  await seconds(clock, 70)
  expect(serveRuns(w)).toEqual([])
  expect(w.toasts.length).toBe(1)
  expect(w.toasts[0]).toMatch(/no core of v0\.3\.0/)
})

test('a state directory the core spells another way finds its core, by the ID', async ($, on) => {
  // XDG_STATE_HOME as the plugin joins it, and the path as the core cleans and reports it
  const dir = '/state/./x/pinboard/claude-code'
  const clean = '/state/x/pinboard/claude-code'
  const w = world({ env: { XDG_STATE_HOME: '/state/./x', HOME: '/home/u' } })
  w.serve = wd => {
    wd.programs.set(A, { version: '0.3.0', state: clean })
    // the engine reads the file by the clean path
    wd.files.set(`${clean}/core.json`, coreFile(A))
    return { exitCode: 0 }
  }
  const clock = await start($, on, w)
  await seconds(clock, 40)
  expect(serveRuns(w)).toEqual([['pinboard', 'serve', '--listen', '127.0.0.1:48791', '--state', dir, '--detach']])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  expect(w.tools).toEqual(['pin_0_3_0'])
  expect(w.toasts).toEqual([])
})

test('an older core found within 30 seconds of a start is used, since no start may follow its exit', async ($, on) => {
  const w = world({ serve: () => ({ exitCode: 1, stderr: 'no' }) })
  const clock = await start($, on, w)
  // the session of an older plugin brought its core up meanwhile
  serves(B, '0.2.9')(w)
  await seconds(clock, 6)
  expect(w.set).toEqual([`PINBOARD_URL=${B}`])
  expect(w.reqs.some(r => r.includes('/api/exit'))).toBe(false)
  expect(serveRuns(w).length).toBe(1)
})

test('a core that moved is found after 5 failed polls: PINBOARD_URL is set again and the tools of a new version register', async ($, on) => {
  const w = running('0.3.0')
  const clock = await start($, on, w)
  await seconds(clock, 3)
  // another session replaced the core: it listens elsewhere now
  w.programs.delete(A)
  serves(B, '0.3.1')(w)
  await seconds(clock, 4)
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  await seconds(clock, 3)
  expect(w.set).toEqual([`PINBOARD_URL=${A}`, `PINBOARD_URL=${B}`])
  expect(w.tools).toEqual(['pin_0_3_0', 'pin_0_3_1'])
  expect(serveRuns(w)).toEqual([])
  expect(w.toasts).toEqual([])
})

test('a core that died is started again after 5 failed polls, and not twice within 30 seconds', async ($, on) => {
  const w = running('0.3.0')
  const clock = await start($, on, w)
  w.programs.delete(A)
  w.serve = () => ({ exitCode: 1, stderr: 'no' })
  await seconds(clock, 20)
  expect(serveRuns(w).length).toBe(1)
  await seconds(clock, 20)
  expect(serveRuns(w).length).toBe(2)
})

for (const [what, env] of [
  ['without a PINBOARD_URL', {}],
  ['with a PINBOARD_URL', { PINBOARD_URL: 'http://127.0.0.1:40500' }],
  ['with the URL of the core.json as PINBOARD_URL', { PINBOARD_URL: A }],
] as const) {
  test(`a session of a Paseo agent ${what} stands down`, async ($, on) => {
    const w = running('0.3.0', { env: { XDG_STATE_HOME: '/state', HOME: '/home/u', PASEO_AGENT_ID: 'agent-1', ...env } })
    const clock = await start($, on, w)
    await seconds(clock, 60)
    expect(w.reqs).toEqual([])
    expect(w.runs).toEqual([])
    expect(w.tools).toEqual([])
    expect(w.commands).toEqual([])
    expect(w.set).toEqual([])
    expect(w.toasts).toEqual([])
  })
}

test('a session outside Paseo that inherits a PINBOARD_URL gets its board here', async ($, on) => {
  const w = running('0.3.0', { env: { XDG_STATE_HOME: '/state', HOME: '/home/u', PINBOARD_URL: 'http://127.0.0.1:40500' } })
  await start($, on, w)
  expect(w.tools).toEqual(['pin_0_3_0'])
  expect(w.commands).toEqual(['pinboard-pane'])
  expect(w.set).toEqual([`PINBOARD_URL=${A}`])
})

test('a core from before core.json on port 48790 is pointed out once, with whose it may be and the command that stops the holder of the port', async ($, on) => {
  const w = world({ programs: new Map([[OLD, { old: true }]]), serve: () => ({ exitCode: 1, stderr: 'no' }) })
  const clock = await start($, on, w)
  const notices = () => w.toasts.filter(t => t.includes('48790'))
  expect(notices().length).toBe(1)
  expect(notices()[0]).toMatch(
    /may belong to a Paseo or a Claude Code session with an older pinboard plugin, which starts it again: update or close that first, then stop the core with: fuser -k -TERM 48790\/tcp$/,
  )
  // by name, the cores in use would go too
  expect(notices()[0]).not.toMatch(/pkill|taskkill/)
  expect(w.reqs.every(r => r.startsWith('GET'))).toBe(true)
  // the next start, still without a core.json, says nothing again
  await seconds(clock, 40)
  expect(serveRuns(w).length).toBe(2)
  expect(notices().length).toBe(1)
})

for (const [what, file, program] of [
  ['nothing answers there', undefined, undefined],
  ['a core of today answers there', undefined, { version: '0.3.0', state: '/state/pinboard' }],
  ['another program answers there', undefined, { name: 'grafana' }],
  ['a core.json exists', coreFile(B), { old: true }],
] as const) {
  test(`port 48790 gets no notice when ${what}`, async ($, on) => {
    const w = world({ files: new Map(file ? [[FILE, file]] : []), programs: new Map(program ? [[OLD, program]] : []) })
    await start($, on, w)
    expect(w.toasts).toEqual([])
    expect(w.set).toEqual([`PINBOARD_URL=${A}`])
  })
}
