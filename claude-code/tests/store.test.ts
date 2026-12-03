import { expect, test } from 'claude-code/testing'

import { CONFIG, STATE, call, seconds, start, world } from './world'

// How the plugin comes by its boards, against a mocked engine: what has to hold before the store opens, the tools
// of the board library under the session ID, and what other sessions do to the boards, seen by polling.

test('a start registers the twelve tools and opens the boards without a word', async ($, on) => {
  const w = world()
  await start($, on, w)
  expect(w.tools.length).toBe(12)
  expect(w.tools).toContain('pin_decision')
  expect(w.commands).toEqual(['pinboard-pane'])
  expect(w.toasts).toEqual([])
  expect(w.reqs).toEqual([])
  // the state directory is that of this configuration directory from now on
  expect(w.files.text(`${STATE}/config-dir`)).toBe(CONFIG)
})

test('the first pin makes the board of the session, in a framed file', async ($, on) => {
  const w = world()
  const clock = await start($, on, w)
  const res = await call($, 'pin_status', { summary: 'Tests: 3 of 9 done' })
  expect(res.pin).toBe('p1')
  const board = w.files.board(res.board)
  expect(board.owner).toBe('s1')
  expect(board.pins.map(p => p.summary)).toEqual(['Tests: 3 of 9 done'])
  expect(w.files.framed(`${STATE}/boards/${res.board}.json`)).toBe(true)
  await seconds(clock, 1)
})
