import { atom, read, update } from 'claude-code'
import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import type { BoardView } from '../types'

// Delivery waits this long after the last answer change (docs/contracts.md section 9).
const QUIET_MS = 3000
const RETRY_MS = 30000
// A core that doesn't answer for this many polls in a row is started again, at most once per RETRY_MS.
const DOWN_POLLS = 5
const PLUGIN = 'agent-pinboard'
// The board is named after the session title (docs/contracts.md section 9), read this often; failed name writes
// wait from NAME_BACKOFF_MIN_MS, doubling up to NAME_BACKOFF_MAX_MS, as the Paseo bridge does.
const TITLE_MS = 10000
const NAME_BACKOFF_MIN_MS = 5000
const NAME_BACKOFF_MAX_MS = 300000
const BOARD_NAME_MAX = 60

const board = atom({ plugin: 'agent-pinboard', key: 'board' } as const, null as BoardView)

type BoardRow = { id: string; owner?: string; name?: string; queued: number; unseen: number; answeredAt?: string }
type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> }
type McpContent = { type: string; text?: string }

// Module state: starts over on a reload, which is fine, since everything is read again from the core.
const live = {
  core: 'http://127.0.0.1:8790',
  // The setting Binary; empty to find the core (resolveCore)
  binary: '',
  web: '',
  sessionId: '',
  // The tools of the core, registered under this plugin once the core answered, each with the names of the
  // properties of its input schema: tool.call mixes engine fields (tool_use_id, the agent loop) into the input.
  tools: new Map<string, Set<string>>(),
  instructions: '',
  // The main loop runs a turn: answers wait.
  busy: false,
  sending: false,
  polling: false,
  retryAt: 0,
  lastQueued: 0,
  queuedChangedAt: 0,
  downPolls: 0,
  startedAt: 0,
  // When to read the session title again, and the wait after a failed name write.
  titleAt: 0,
  nameBackoff: 0,
}

// The board name for a session title, as the Paseo bridge makes it: one line, at most BOARD_NAME_MAX characters,
// cut with an ellipsis.
function boardName(title: string): string {
  const line = title.replace(/\s+/g, ' ').trim()
  const chars = Array.from(line)
  return chars.length <= BOARD_NAME_MAX ? line : `${chars.slice(0, BOARD_NAME_MAX - 1).join('').trimEnd()}…`
}

// The title of this session in the desktop app, from its ccd_session_mgmt server; undefined outside the app
// (a terminal session has no such server) or while the session has no title. The plugin API has none of its own.
async function sessionTitle($: EngineInterface): Promise<string | undefined> {
  try {
    const res = await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
    if (res.isError) return undefined
    const text = (res.content as McpContent[]).find(c => c.type === 'text')?.text ?? ''
    const title = (JSON.parse(text) as { title?: unknown }).title
    return typeof title === 'string' && title.trim() !== '' ? title : undefined
  } catch {
    return undefined
  }
}

// Names the board after the session when the title differs from the name; a board keeps its name while the
// session has no title.
async function nameBoard($: EngineInterface, row: BoardRow, now: number) {
  if (now < live.titleAt) return
  live.titleAt = now + TITLE_MS
  const title = await sessionTitle($)
  if (title === undefined) return
  const name = boardName(title)
  if (name === (row.name ?? '')) return
  let ok = false
  try {
    const res = await $.http.fetch(`${live.core}/api/boards/${row.id}/name`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    ok = res.ok
  } catch {
    ok = false
  }
  if (ok) {
    live.nameBackoff = 0
  } else {
    live.nameBackoff = Math.min(Math.max(live.nameBackoff * 2, NAME_BACKOFF_MIN_MS), NAME_BACKOFF_MAX_MS)
    live.titleAt = now + live.nameBackoff
  }
}

function configure(options: PluginOptions) {
  const port = typeof options.port === 'number' ? options.port : 8790
  live.core = `http://127.0.0.1:${port}`
  if (typeof options.binary === 'string' && options.binary !== '') live.binary = options.binary
  if (typeof options.web === 'string') live.web = options.web
}

async function coreUp($: EngineInterface): Promise<boolean> {
  try {
    return (await $.http.fetch(`${live.core}/api/boards`)).ok
  } catch {
    return false
  }
}

// The platform as the release bundles name it (cores/<os>-<arch>/), from uname's words; undefined for one it lacks.
function platform(sysname: string, machine: string): { os: string; arch: string; exe: string } | undefined {
  const os = { Linux: 'linux', Darwin: 'darwin', Windows_NT: 'windows' }[sysname]
  const arch = { x86_64: 'amd64', amd64: 'amd64', AMD64: 'amd64', arm64: 'arm64', aarch64: 'arm64', ARM64: 'arm64' }[
    machine
  ]
  if (os === undefined || arch === undefined) return undefined
  return { os, arch, exe: os === 'windows' ? '.exe' : '' }
}

// The core to start: the setting Binary when set (the Nix package sets it to its own core), else the one a release
// bundles in this plugin's folder for this platform, else agent-pinboard on the PATH. A bundled core gets the view
// bundled beside it.
async function resolveCore($: EngineInterface): Promise<{ binary: string; web: string }> {
  if (live.binary !== '') return { binary: live.binary, web: live.web }
  try {
    const root = (await $.process.hookEnv()).CLAUDE_PLUGIN_ROOT
    const machine = await $.session.machine()
    const p = platform(machine.sysname, machine.machine)
    if (root && p) {
      const binary = `${root}/cores/${p.os}-${p.arch}/agent-pinboard${p.exe}`
      if ((await $.fs.stat(binary)).kind === 'file') return { binary, web: live.web || `${root}/web` }
    }
  } catch {
    // No bundled core: a plugin from the repository rather than a release.
  }
  return { binary: 'agent-pinboard', web: live.web }
}

// Starts `agent-pinboard serve --detach`: the core detaches itself (a session of its own; on Windows, no console)
// and outlives Claude Code, with its output in core.log in its state directory, and the call returns once it listens.
async function startCore($: EngineInterface): Promise<boolean> {
  live.startedAt = await $.clock.now()
  const listen = live.core.replace(/^http:\/\//, '')
  const { binary, web } = await resolveCore($)
  const argv = [binary, 'serve', '--listen', listen, '--detach', ...(web ? ['--web', web] : [])]
  try {
    const res = await $.process.run(argv)
    if (res.exitCode !== 0) {
      $.ui.toast(`Pinboard: could not start ${binary}: ${(res.stderr || res.stdout).trim().slice(-300)}`)
      return false
    }
  } catch (err) {
    $.ui.toast(`Pinboard: could not start ${binary}: ${String(err).slice(0, 200)}`)
    return false
  }
  for (let i = 0; i < 8; i++) {
    if (await coreUp($)) return true
    await $.clock.sleep(250)
  }
  $.ui.toast(`Pinboard: ${binary} listens but ${live.core} doesn't answer; see core.log in its state directory`)
  return false
}

async function mcp($: EngineInterface, method: string, params: Record<string, unknown>) {
  const res = await $.http.fetch(`${live.core}/mcp?agent=${encodeURIComponent(live.sessionId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const body = JSON.parse(res.text) as { result?: Record<string, unknown>; error?: { message: string } }
  if (body.error) throw new Error(body.error.message)
  return body.result ?? {}
}

// Registers the tools of the core under this plugin, as mcp__agent-pinboard__<tool>, each call carrying the
// session ID as the agent: the per-session MCP address the Paseo bridge sets in agent.open.before.
async function registerTools($: EngineInterface) {
  const init = await mcp($, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agent-pinboard-claude-code', version: '0.1.0' },
  })
  live.instructions = typeof init.instructions === 'string' ? init.instructions : ''
  const list = (await mcp($, 'tools/list', {})) as { tools?: McpTool[] }
  for (const tool of list.tools ?? []) {
    await $.tool.register({
      name: tool.name,
      description: tool.description ?? tool.name,
      inputSchema: tool.inputSchema ?? { type: 'object' },
    })
    const props = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>
    live.tools.set(tool.name, new Set(Object.keys(props)))
  }
}

async function callTool($: EngineInterface, name: string, args: Record<string, unknown>) {
  const result = (await mcp($, 'tools/call', { name, arguments: args })) as {
    content?: McpContent[]
    isError?: boolean
  }
  const text = (result.content ?? [])
    .map(c => c.text ?? '')
    .filter(t => t !== '')
    .join('\n')
  return result.isError ? { deny: text || `${name} failed` } : { result: text }
}

async function poll($: EngineInterface) {
  if (live.polling) return
  live.polling = true
  try {
    const now = await $.clock.now()
    let res
    try {
      res = await $.http.fetch(`${live.core}/api/boards`)
    } catch {
      res = undefined
    }
    if (!res?.ok) {
      live.downPolls += 1
      if (live.downPolls >= DOWN_POLLS && now - live.startedAt >= RETRY_MS) {
        live.downPolls = 0
        await startCore($)
      }
      return
    }
    live.downPolls = 0
    if (live.tools.size === 0) await registerTools($)

    const rows = (JSON.parse(res.text) as { boards: BoardRow[] }).boards
    const row = rows.find(b => b.owner === live.sessionId)

    const view: BoardView = row ? { id: row.id, unseen: row.unseen, queued: row.queued } : null
    const shown = await read($, board)
    if (JSON.stringify(shown) !== JSON.stringify(view)) await update($, board, () => view)

    if (!row) return
    await nameBoard($, row, now)
    if (row.queued !== live.lastQueued) {
      live.lastQueued = row.queued
      live.queuedChangedAt = now
    }
    const answeredAt = row.answeredAt ? Date.parse(row.answeredAt) : 0
    const quietSince = Math.max(answeredAt, live.queuedChangedAt)
    if (row.queued > 0 && !live.busy && !live.sending && now >= live.retryAt && now - quietSince >= QUIET_MS) {
      await deliver($, row.id)
    }
  } catch {
    // Core mid-restart or an odd answer: try again next tick.
  } finally {
    live.polling = false
  }
}

// Implicit Go: flush the queue and send it as one prompt, which starts a turn once the session is idle.
async function deliver($: EngineInterface, id: string) {
  live.sending = true
  try {
    const res = await $.http.fetch(`${live.core}/api/boards/${id}/flush`, { method: 'POST' })
    if (!res.ok) return
    const flushed = JSON.parse(res.text) as { text: string; answers: unknown[] }
    if (!flushed.text) return
    live.busy = true
    try {
      await $.prompt.submit({ text: flushed.text })
    } catch {
      live.busy = false
      live.retryAt = (await $.clock.now()) + RETRY_MS
      await $.http.fetch(`${live.core}/api/boards/${id}/unflush`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answers: flushed.answers }),
      })
    }
  } finally {
    live.sending = false
  }
}

// Opens the board in the desktop app's browser pane. A mod can't draw an http:// link on the desktop surface,
// so it asks the Claude_Browser server to load the board, then the app's ccd_view server to show the pane: the app
// brings the pane into view for the model's own preview_start, not for one a plugin makes. Where loading fails, the
// toast says why and the URL goes to the clipboard, the toast first, since a copy can fail on its own.
async function openBoard($: EngineInterface, url: string, surface: string) {
  let why: string
  try {
    const res = await $.mcp.call('Claude_Browser', 'preview_start', { url })
    if (!res.isError) {
      try {
        await $.mcp.call('ccd_view', 'show_pane', { pane: 'preview' })
      } catch {
        // Loaded but not shown: the Browser pane holds the board once the user opens it.
      }
      return
    }
    why = JSON.stringify(res.content).slice(0, 200)
  } catch (err) {
    why = String(err).slice(0, 200)
  }
  $.ui.toast(`Pinboard: the browser pane refused (${why}). Open ${url} by hand`)
  try {
    await $.ui.copy({ text: url, surface: surface as never })
  } catch {
    // The toast has the URL.
  }
}

export const register: Register = (on, options) => {
  configure(options)

  on('session.start', async ($, e, next) => {
    live.sessionId = await $.session.id()
    if ((await coreUp($)) || (await startCore($))) {
      try {
        await registerTools($)
      } catch {
        // poll registers them once the core answers MCP.
      }
    }
    $.clock.every(1000, () => poll($))
    return next(e)
  })

  // The server instructions of the core, which an MCP client would put in the system prompt.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!live.instructions) return composed
    return {
      sections: [
        ...composed.sections,
        { id: `${PLUGIN}:instructions`, text: `# Pinboard\n\n${live.instructions}`, scope: 'session' as const },
      ],
    }
  })

  // Serves the registered tools. At tool.call rather than tool.run, which hears a tool only by its exact name,
  // and the names come from the core at run time. Answering here skips the permission check, as a pinboard
  // the session was given needs none.
  on('tool.call', ($, e, next) => {
    const prefix = `mcp__${PLUGIN}__`
    const name = e.tool.startsWith(prefix) ? e.tool.slice(prefix.length) : ''
    const props = live.tools.get(name)
    if (!props) return next(e)
    const input = e as unknown as Record<string, unknown>
    const args = Object.fromEntries(Object.entries(input).filter(([k]) => props.has(k)))
    return callTool($, name, args)
  }).catch(() => ({ deny: 'the pinboard core did not answer' }))

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) live.busy = true
    return next(e)
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) live.busy = false
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const view = await read($, board)
    if (view === null) return next(e)

    const { Box, Button, Text } = $.ui.resolve(e)
    const url = `${live.core}/?board=${view.id}`

    return (
      <Box>
        <Text>Pinboard</Text>
        {view.unseen > 0 ? <Text color="warning"> ●</Text> : null}
        {view.queued > 0 ? <Text dimColor> {view.queued} queued</Text> : null}
        <Text> </Text>
        <Button key="open" label="Open" onPress={() => openBoard($, url, e.surface)} />
      </Box>
    )
  })
}
