# web/: the view

The board in the browser, built against `docs/contracts.md` sections 2 to 5, 7 and 8. TypeScript bundled by
esbuild, no framework, no runtime dependencies; the tooling follows beads-graph.

```sh
nix shell nixpkgs#nodejs
npm ci
npm run build      # dist/ (index.html, style.css, app.js) for the core to serve
npm run typecheck
npm test           # board rules, markdown subset, free-form frame, dev controls (node --test, Node 24 strips the types)
npm run dev        # http://127.0.0.1:8000/ and the stub host at /dev/host.html
```

## Files

- `src/main.ts`: the board list, one board, Go, live updates from `/api/events`, dev reload.
- `src/pins.ts`: one pin: kind, summary, links, folded detail, the controls of its kind, draft and queued state.
- `src/logic.ts`: the rules without DOM: actions per kind, what can be sent, the answer built from a draft.
- `src/frame.ts`: free-form pins: the sandboxed iframe, `window.pinboard` and its messages (section 5).
- `src/host.ts`: the view side of the host messages (section 8).
- `src/api.ts`, `src/markdown.ts`, `src/dom.ts`, `src/types.ts`, `src/dev-controls.ts`.

Drafts are saved to the core 400 ms after the last keystroke. A pin is redrawn only when its state changed, and the
list never moves an element it keeps: a free-form frame would reload its document.

## npm run dev

`npm run dev` serves the view behind a stub of the core API: `docs/fixtures/board.json` and a second small board, kept
in memory, with drafts, answers, seen, flush, unflush and `event: board`. `GET /api/dev` answers, so the view runs in
dev mode. Two dev-only endpoints play an agent: `POST /dev/update` with `{"pin", ...fields}` acts as `pin_update`
(revision up, `previous` kept, `changed` set, `rephrase` cleared), and `POST /dev/reset` loads the fixture again.
`PORT`, `HOST` and `BOARD` (another board file) change the defaults.

`/dev/host.html` embeds the view and plays the host side of section 8: it answers `ready` with `hello` and the
capabilities ticked, flushes on `go` and shows the text the agent would get, answers `go-result` (or, with "Go fails"
ticked, calls unflush and reports the failure), sends `theme` and `board`, and logs every message both ways.

Like the core's `serve --dev`, the dev server rebuilds on every change under `src/` or `static/` and sends
`event: reload`; an open view reloads and comes back to the same board, scroll position and expanded details.

## Dev controls

In dev mode a box in the lower left holds controls a job put there for the user to tune its parameters live. It is
taken from beads-graph (bd-fal.78 there) with the same API, starts collapsed and remembers whether it was open. A
job adds a control with one call to `devControl` from `src/dev-controls.ts`, next to the constant it tunes:

```ts
devControl({ kind: "slider", id: "seen.delay", job: "bd-dkvlu.9", label: "Seen after (ms)",
  min: 0, max: 5000, step: 100, default: SEEN_DELAY, set: (v) => (SEEN_DELAY = v) });
```

`kind` is `slider`, `number` (both with `min`, `max`, `step`) or `toggle` (a boolean `default`). `set` applies a value
live; the view redraws after it. Each value persists in localStorage under its `id`; each control has a reset (↺) to
the default, and Copy values puts every value on the clipboard, one line per control (`bd-dkvlu.9 seen.delay = 600`),
to paste to the orchestrator.

One difference from beads-graph: the board has no issue graph, so the view can't tell when a job is closed, and every
registered control shows in dev mode. The rule stays: before a job closes, it writes the settled values into the code
as defaults and removes its `devControl` calls. The box is for trying values, not a place for settings. None are
registered now.

## Hostile frame check

`node dev/hostile-check.mjs <core-url> <chromium-binary>` pins hostile free-form pins on a running core (one per
way out of the frame, one that abuses the messages), opens the board in headless Chromium over CDP, clicks a link and
a button in them, and checks that no request reaches a canary server, that only the clicked submit is queued, and
that oversize saves and resizes are refused or clamped. Run it inside a memory-capped scope against
`agent-pinboard serve --dev web`; it removes its pins at the end.
