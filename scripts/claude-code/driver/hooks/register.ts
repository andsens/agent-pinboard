import type { Register } from 'claude-code'

// DRIVE_ROLE `pin` makes DRIVE_N status pins one after the other; `claim` claims the board of the session DRIVE_FROM.
// Every session begins at DRIVE_START, in epoch milliseconds.

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'drive', description: 'Drive the pinboard tools for a test' })
    return next(e)
  })

  on('command.run', { command: 'drive' }, async $ => {
    const dir = (await $.env.get('DRIVE_DIR')) ?? ''
    const role = (await $.env.get('DRIVE_ROLE')) ?? 'pin'
    const id = (await $.env.get('DRIVE_ID')) ?? role
    const n = Number((await $.env.get('DRIVE_N')) ?? 20)
    const start = Number((await $.env.get('DRIVE_START')) ?? 0)
    const prefix = (await $.env.get('DRIVE_TOOLS')) ?? 'mcp__pinboard__'
    const report: Record<string, unknown> = { id, role, session: await $.session.id() }
    const tool = async (name: string, input: Record<string, unknown>) => {
      const res = (await $.tool.call({ tool: `${prefix}${name}`, ...input } as never)) as Record<string, unknown>
      const text = String(res.text ?? res.result ?? res.deny ?? JSON.stringify(res))
      try {
        return JSON.parse(text) as Record<string, any>
      } catch {
        return { raw: text }
      }
    }
    // a wait inside a call of the engine does not count against the time a hook has
    while (Date.now() < start) await $.process.run(['sleep', '0.05'])
    const began = Date.now()
    if (role === 'pin') {
      const boards: Record<string, number> = {}
      const errors: string[] = []
      for (let i = 0; i < n; i++) {
        const res = await tool('pin_status', { summary: `${id} ${i}` })
        if (typeof res.board === 'string') {
          boards[res.board] = (boards[res.board] ?? 0) + 1
          if (i === 0) await $.fs.write(`${dir}/board-${id}`, res.board)
        } else {
          errors.push(JSON.stringify(res).slice(0, 300))
        }
      }
      report.boards = boards
      report.errors = errors
    } else {
      const from = (await $.env.get('DRIVE_FROM')) ?? 'A'
      let board = ''
      for (let i = 0; i < 400 && board === ''; i++) {
        board = await $.fs.read(`${dir}/board-${from}`).catch(() => '')
        if (board === '') await $.process.run(['sleep', '0.02'])
      }
      const wait = (await $.env.get('DRIVE_WAIT')) ?? '0.15'
      await $.process.run(['sleep', wait])
      report.claimed = board
      report.claim = await tool('board_claim', { board })
    }
    report.ms = Date.now() - began
    await $.fs.write(`${dir}/report-${id}.json`, JSON.stringify(report, null, 2))
    return { text: `drive ${id} done` }
  })
}
