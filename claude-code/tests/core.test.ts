import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import { ask, coreFile, oldCoreRuns, older, probe, stateHome, stopListener } from '../hooks/core'

// The core of a release, found and downloaded at session start, against a mocked engine: a release at a fake base
// URL, a cache folder in memory and tar answered by the test. scripts/test-claude-download.sh runs the same path for real.

const BASE = 'http://127.0.0.1:9/releases'
const ASSET = 'pinboard-linux-amd64.tar.gz'
// The engine hands a fetched body over as the UTF-8 of the text a hook answers, so the fake archive is text.
const ARCHIVE = 'a fake tar.gz'
const CACHE = '/cache/pinboard/cores/v1.2.3/linux-amd64'
const STATE = '/state/pinboard/claude-code'
const CORE = 'http://127.0.0.1:41001'

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')

type World = { version?: string; sums: string; files: Set<string>; runs: string[][]; fetched: string[]; toasts: string[] }

// The engine beneath the plugin with no core for its state directory: the plugin finds its binary and starts it.
async function start($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World) {
  mock.clock(on, { now: Date.parse('2026-12-02T12:00:00Z') })
  mock.env(on, { PINBOARD_RELEASES_URL: `${BASE}/`, XDG_CACHE_HOME: '/cache', XDG_STATE_HOME: '/state', HOME: '/home/u' })
  on('env.set', () => ({ value: {} }))
  const reply = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })
  const served = () => world.runs.some(argv => argv[1] === 'serve')
  on('session.id', () => ({ value: 's1' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'pinboard-pane' } }))
  on('mcp.call', () => ({ value: { isError: true, content: [] } }))
  on('session.machine', () => ({
    value: { sysname: 'Linux', release: '6.18.0', machine: 'x86_64', packageManagers: [], runtimes: [] },
  }))
  on('ui.toast', (_, e) => {
    world.toasts.push(e.text)
    return { value: undefined }
  })
  on('http.fetch', (_, e) => {
    // the core answers once a serve ran; before, nothing listens and the engine rejects
    if (e.url.startsWith(CORE) || e.url.startsWith('http://127.0.0.1:48790')) {
      if (!e.url.startsWith(CORE) || !served()) throw new Error(`$.http.fetch(${e.url}) failed: ECONNREFUSED`)
      if (e.url.endsWith('/api/health')) return reply(200, JSON.stringify({ name: 'pinboard', version: '1.2.3', state: STATE, id: 'core-1' }))
      return reply(200, e.url.includes('/mcp') ? JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }) : '{"boards":[]}')
    }
    world.fetched.push(e.url)
    if (e.url === `${BASE}/v1.2.3/SHA256SUMS`) return reply(200, world.sums)
    if (e.url === `${BASE}/v1.2.3/${ASSET}`) return reply(200, ARCHIVE)
    return reply(404)
  })
  on('fs.read', (_, e) => {
    if (e.path === `${STATE}/core.json` && served()) return { value: JSON.stringify({ url: CORE, pid: 1, version: '1.2.3', id: 'core-1' }) }
    if (e.path.endsWith('/.claude-plugin/plugin.json')) {
      return { value: JSON.stringify({ name: 'pinboard', ...(world.version ? { version: world.version } : {}) }) }
    }
    throw new Error(`ENOENT: ${e.path}`)
  })
  on('fs.exists', (_, e) => ({ value: world.files.has(e.path) }))
  on('fs.write', (_, e) => {
    world.files.add(e.path)
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    world.files.delete(e.from)
    world.files.add(e.to)
    return { value: undefined }
  })
  on('fs.list', () => ({ value: [] }))
  on('fs.remove', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    world.runs.push([...e.argv])
    if (e.argv[0] === 'tar') world.files.add(`${e.argv[4]}/bin/pinboard`)
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
}

const world = async (fields: Partial<World>): Promise<World> => ({
  sums: `${await sha256(ARCHIVE)}  ${ASSET}\n${'0'.repeat(64)}  pinboard-darwin-arm64.tar.gz\n`,
  files: new Set(),
  runs: [],
  fetched: [],
  toasts: [],
  ...fields,
})

test('a copy from a release downloads the core of its version, checks it and starts it', async ($, on) => {
  const w = await world({ version: '1.2.3' })
  await start($, on, w)
  expect(w.fetched).toEqual([`${BASE}/v1.2.3/SHA256SUMS`, `${BASE}/v1.2.3/${ASSET}`])
  const tar = w.runs.find(argv => argv[0] === 'tar')
  expect(tar?.slice(0, 2)).toEqual(['tar', '-xzf'])
  expect(tar?.[2]).toMatch(new RegExp(`^${CACHE}\\.tmp-[0-9a-f]{8}/${ASSET}$`))
  expect(w.runs.find(argv => argv[0] === 'chmod')?.[1]).toBe('755')
  expect(w.files.has(`${CACHE}/bin/pinboard`)).toBe(true)
  expect(w.runs.find(argv => argv[1] === 'serve')).toEqual([
    `${CACHE}/bin/pinboard`,
    'serve',
    '--listen',
    '127.0.0.1:48791',
    '--state',
    STATE,
    '--detach',
  ])
})

test('a core in the cache starts without a download', async ($, on) => {
  const w = await world({ version: '1.2.3', files: new Set([`${CACHE}/bin/pinboard`]) })
  await start($, on, w)
  expect(w.fetched).toEqual([])
  expect(w.runs.find(argv => argv[1] === 'serve')?.[0]).toBe(`${CACHE}/bin/pinboard`)
})

test('an archive that differs from SHA256SUMS starts nothing and points at Binary', async ($, on) => {
  const w = await world({ version: '1.2.3', sums: `${'1'.repeat(64)}  ${ASSET}\n` })
  await start($, on, w)
  expect(w.runs).toEqual([])
  expect(w.toasts.join('\n')).toMatch(/no core of v1\.2\.3: .*SHA256SUMS says 1{64}.*Binary/)
})

test('a checkout downloads nothing and starts pinboard from the PATH', async ($, on) => {
  const w = await world({})
  await start($, on, w)
  expect(w.fetched).toEqual([])
  expect(w.runs.find(argv => argv[1] === 'serve')?.[0]).toBe('pinboard')
})

test('the setting Binary wins over the release', { options: { binary: '/opt/pinboard' } }, async ($, on) => {
  const w = await world({ version: '1.2.3' })
  await start($, on, w)
  expect(w.fetched).toEqual([])
  expect(w.runs.find(argv => argv[1] === 'serve')?.[0]).toBe('/opt/pinboard')
})

// The version order and the probe of a core URL, as plain functions over a fetch the test answers.

// Ascending by semver precedence.
const ASCENDING = [
  '0.0.0-20261201120000-abc1234', // the Nix stamp, by date
  '0.0.0-20261202120000-abc1234',
  '0.0.0',
  '0.2.1-alpha',
  '0.2.1-alpha.1',
  '0.2.1-alpha.beta', // a numeric identifier is below an alphanumeric one
  '0.2.1-beta.2',
  '0.2.1-beta.11', // numeric identifiers by value
  '0.2.1-rc.1',
  '0.2.1',
  '0.2.2-0.20261202120000-abcdef123456', // a Go pseudo-version
  '0.2.2',
  '0.10.0',
  '1.0.0',
  '1.0.1-0.20261202120000-abcdef123456',
]

test('older orders releases, pre-releases, pseudo-versions and Nix stamps', () => {
  for (let i = 0; i < ASCENDING.length; i++) {
    for (let j = 0; j < ASCENDING.length; j++) {
      expect(`${ASCENDING[i]} < ${ASCENDING[j]}: ${older(ASCENDING[i], ASCENDING[j])}`).toBe(
        `${ASCENDING[i]} < ${ASCENDING[j]}: ${i < j}`,
      )
    }
  }
})

test('older ignores build metadata, a leading v and space around', () => {
  expect(older('0.2.2+dirty', '0.2.2')).toBe(false)
  expect(older('0.2.2', '0.2.2+dirty')).toBe(false)
  expect(older('0.2.1+dirty', 'v0.2.2')).toBe(true)
  expect(older('0.2.2-0.20261202120000-abcdef123456+dirty', '0.2.2')).toBe(true)
  expect(older('v0.2.2', '0.2.2')).toBe(false)
  expect(older('v0.2.1', ' 0.2.2\n')).toBe(true)
})

test("older can't tell when a side is no version", () => {
  const garbage = [undefined, null, '', ' ', 'v', '(devel)', 'latest', '1.2', '1.2.3.4', '01.2.3', '1.2.3-01', '1.2.3-', '1.2.3-a..b', '1.2.3+', '1.2.3 4']
  for (const g of garbage) {
    expect(`${g}: ${older(g, '0.2.2')}, ${older('0.2.2', g)}, ${older(g, g)}`).toBe(`${g}: undefined, undefined, undefined`)
  }
})

// An engine of nothing but what the functions under test call.
type Reply = { status: number; text: string } | Error | 'silence'
type Parts = { env?: Record<string, string>; files?: Record<string, string>; fetch?: (url: string) => Reply }
function engine(parts: Parts) {
  const asked: string[] = []
  const wakes: (() => void)[] = []
  const $ = {
    env: { get: async (name: string) => parts.env?.[name] },
    fs: {
      read: async (path: string) => {
        const text = parts.files?.[path]
        if (text === undefined) throw new Error(`ENOENT: ${path}`)
        return text
      },
    },
    http: {
      fetch: async (url: string) => {
        asked.push(url)
        const reply = parts.fetch?.(url) ?? new Error('ECONNREFUSED')
        if (reply === 'silence') return new Promise<never>(() => {})
        if (reply instanceof Error) throw reply
        return { ...reply, ok: reply.status >= 200 && reply.status < 300, headers: {} }
      },
    },
    // a sleep ends when the test passes the time
    clock: { sleep: (_ms: number) => new Promise<void>(resolve => wakes.push(resolve)) },
  } as unknown as Parameters<typeof probe>[0]
  return { $, asked, pass: () => wakes.forEach(wake => wake()) }
}

test('the state directory is claude-code in the state directory of pinboard, by the convention of the system', async () => {
  // the table of TestStateDirByOS in main_test.go
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', HOME: '/home/u', XDG_STATE_HOME: '/xdg' }
  const home = { HOME: '/home/u' }
  const cases: [string, Record<string, string>, string][] = [
    ['Windows_NT', env, 'C:\\Users\\u\\AppData\\Local\\pinboard\\claude-code'],
    ['Darwin', env, '/home/u/Library/Application Support/pinboard/claude-code'],
    ['Linux', env, '/xdg/pinboard/claude-code'],
    ['Linux', home, '/home/u/.local/state/pinboard/claude-code'],
    ['FreeBSD', home, '/home/u/.local/state/pinboard/claude-code'],
    // clean, as the core reports it
    ['Linux', { XDG_STATE_HOME: '/xdg//state/' }, '/xdg/state/pinboard/claude-code'],
    ['Windows_NT', { LOCALAPPDATA: 'C:/Users/u/AppData/Local\\' }, 'C:\\Users\\u\\AppData\\Local\\pinboard\\claude-code'],
  ]
  for (const [sysname, variables, want] of cases) {
    expect(`${sysname}: ${await stateHome(engine({ env: variables }).$, sysname)}`).toBe(`${sysname}: ${want}`)
  }
  for (const sysname of ['Windows_NT', 'Darwin', 'Linux']) {
    expect(await stateHome(engine({}).$, sysname).then(dir => dir, () => 'an error')).toBe('an error')
  }
})

const FILE = { url: CORE, id: 'core-1' }

test('the URL and the ID of a core are read from the core.json of the state directory', async () => {
  const file = JSON.stringify({ url: CORE, pid: 4242, version: '0.3.0', id: 'core-1' })
  expect(await coreFile(engine({ files: { [`${STATE}/core.json`]: file } }).$, STATE, 'Linux')).toEqual(FILE)
  expect(await coreFile(engine({ files: { 'C:\\state\\core.json': file } }).$, 'C:\\state', 'Windows_NT')).toEqual(FILE)
  // the separator is that of the system: a relative XDG_STATE_HOME gives a relative state directory
  for (const sysname of ['Linux', 'Darwin']) {
    expect(await coreFile(engine({ files: { 'rel/pinboard/claude-code/core.json': file } }).$, 'rel/pinboard/claude-code', sysname)).toEqual(FILE)
  }
  expect(await coreFile(engine({ files: { 'rel\\claude-code\\core.json': file } }).$, 'rel\\claude-code', 'Windows_NT')).toEqual(FILE)
  // a file without an ID names no core
  const none = [undefined, '', '{"url": "http://127', 'null', '[]', '{}', '{"url": 41001, "id": "core-1"}']
  for (const text of [...none, `{"url": "${CORE}"}`, `{"url": "${CORE}", "id": ""}`, `{"url": "${CORE}", "id": 7}`]) {
    const files: Record<string, string> = text === undefined ? {} : { [`${STATE}/core.json`]: text }
    expect(`${text}: ${await coreFile(engine({ files }).$, STATE, 'Linux')}`).toBe(`${text}: undefined`)
  }
})

const health = (body: unknown, status = 200): Reply => ({ status, text: typeof body === 'string' ? body : JSON.stringify(body) })

test('probe finds a core live when its health names pinboard and the ID of the core.json, whatever the state directory', async () => {
  const { $, asked } = engine({ fetch: () => health({ name: 'pinboard', version: '0.3.0', state: '/elsewhere', id: 'core-1' }) })
  expect(await probe($, FILE)).toEqual({ ...FILE, version: '0.3.0' })
  expect(asked).toEqual([`${CORE}/api/health`])
  // a core without a version is live, with a version that compares with none
  expect(await probe(engine({ fetch: () => health({ name: 'pinboard', id: 'core-1' }) }).$, FILE)).toEqual({ ...FILE, version: '' })
})

test('probe finds no live core behind anything else', async () => {
  const dead: [string, Reply][] = [
    ['a refused connection', new Error('ECONNREFUSED')],
    ['another name', health({ name: 'grafana', version: '0.3.0', state: STATE, id: 'core-1' })],
    ['another ID', health({ name: 'pinboard', version: '0.3.0', state: STATE, id: 'core-2' })],
    ['no ID', health({ name: 'pinboard', version: '0.3.0', state: STATE })],
    ['a core from before health had a body', health('', 204)],
    ['the right body under another status', health({ name: 'pinboard', version: '0.3.0', state: STATE, id: 'core-1' }, 404)],
    ['a page', health('<html>pinboard</html>')],
    ['JSON null', health('null')],
  ]
  for (const [what, reply] of dead) {
    expect(`${what}: ${JSON.stringify(await probe(engine({ fetch: () => reply }).$, FILE))}`).toBe(`${what}: undefined`)
  }
})

test('a request that gets no answer in 2 seconds counts as unanswered', async () => {
  const { $, pass } = engine({ fetch: () => 'silence' })
  let done = false
  const probing = probe($, FILE).then(core => {
    done = true
    return core
  })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(done).toBe(false)
  pass()
  expect(await probing).toBeUndefined()
  // and an answer in time is the answer
  expect((await ask(engine({ fetch: () => health('late', 503) }).$, `${CORE}/x`))?.status).toBe(503)
})

test('a core from before core.json is one that answers health with a bare 204 and lists boards', async () => {
  const old = (boards: Reply) => (url: string) => (url.endsWith('/api/health') ? health('', 204) : boards)
  const { $, asked } = engine({ fetch: old(health({ boards: [] })) })
  expect(await oldCoreRuns($)).toBe(true)
  expect(asked).toEqual(['http://127.0.0.1:48790/api/health', 'http://127.0.0.1:48790/api/boards'])
  const others: [string, (url: string) => Reply][] = [
    ['nothing', () => new Error('ECONNREFUSED')],
    ['a core of today', () => health({ name: 'pinboard', version: '0.3.0', state: '/state/pinboard' })],
    ['a 204 without boards', old(health('not found', 404))],
    ['a 204 with other JSON', old(health({ status: 'ok' }))],
    ['a 204 that then goes away', old(new Error('ECONNREFUSED'))],
  ]
  for (const [what, fetch] of others) {
    expect(`${what}: ${await oldCoreRuns(engine({ fetch }).$)}`).toBe(`${what}: false`)
  }
})

test('the stop command ends the listener of the port, by the tools of the system', () => {
  expect(stopListener(48790, 'Linux')).toBe('fuser -k -TERM 48790/tcp')
  expect(stopListener(48790, 'Darwin')).toBe('lsof -ti tcp:48790 -s tcp:LISTEN | xargs kill')
  expect(stopListener(48790, 'Windows_NT')).toBe('Stop-Process -Id (Get-NetTCPConnection -LocalPort 48790 -State Listen).OwningProcess')
})
