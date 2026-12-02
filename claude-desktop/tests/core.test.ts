import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

// The core of a release, found and downloaded at session start, against a mocked engine: a release at a fake base
// URL, a cache folder in memory and tar answered by the test. scripts/test-claude-download.sh runs the same path for real.

const BASE = 'http://127.0.0.1:9/releases'
const ASSET = 'pinboard-linux-amd64.tar.gz'
// The engine hands a fetched body over as the UTF-8 of the text a hook answers, so the fake archive is text.
const ARCHIVE = 'a fake tar.gz'
const CACHE = '/cache/pinboard/cores/v1.2.3/linux-amd64'

const sha256 = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')

type World = { version?: string; sums: string; files: Set<string>; runs: string[][]; fetched: string[]; toasts: string[] }

// The engine beneath the plugin with no core on the port: the plugin finds its core and starts it.
async function start($: Parameters<TestBody>[0], on: Parameters<TestBody>[1], world: World) {
  mock.clock(on, { now: Date.parse('2026-12-02T12:00:00Z') })
  mock.env(on, { PINBOARD_RELEASES_URL: `${BASE}/`, XDG_CACHE_HOME: '/cache', HOME: '/home/u' })
  const reply = (status: number, text = '') => ({ value: { status, ok: status < 300, headers: {}, text } })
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
    // the core answers once a serve ran
    if (e.url.startsWith('http://127.0.0.1:48790')) {
      if (!world.runs.some(argv => argv[1] === 'serve')) return reply(502)
      return reply(200, e.url.includes('/mcp') ? JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }) : '{"boards":[]}')
    }
    world.fetched.push(e.url)
    if (e.url === `${BASE}/v1.2.3/SHA256SUMS`) return reply(200, world.sums)
    if (e.url === `${BASE}/v1.2.3/${ASSET}`) return reply(200, ARCHIVE)
    return reply(404)
  })
  on('fs.read', (_, e) => {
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
    '127.0.0.1:48790',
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
