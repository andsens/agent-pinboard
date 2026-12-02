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

- `src/main.ts`: the board list, one board in three regions (critical pins, the rest, status), live updates from
  `/api/events`, dev reload.
- `src/pins.ts`: one compact pin: summary with age and markers (badge, reworded, behind), icon actions, a row of
  folded extras, options as buttons or checkboxes, the growing text field, queued state.
- `src/logic.ts`: the rules without DOM: actions per kind, regions and their order, what can be sent, the answer built
  from a draft, ages.
- `src/pin-ui.ts`: what a pin offers without drawing it: its text field and placeholder, the icon row in order with
  its labels, what a press on an icon does.
- `src/pin-view.ts`, `static/pin.html`: one free-form pin on a page of its own, for a host that draws the board itself
  and frames only the agent HTML (the native board of the Paseo plugin); it tells the host its height with `size`.
- `src/icons.ts`: the line icons of the pin buttons.
- `src/frame.ts`: free-form pins: the sandboxed iframe, `window.pinboard` and its messages (section 5).
- `src/host.ts`: the view side of the host messages (section 8).
- `src/api.ts`, `src/markdown.ts`, `src/dom.ts`, `src/types.ts`, `src/dev-controls.ts`.

`types.ts`, `logic.ts` and `pin-ui.ts` hold no DOM and are shared: the Paseo plugin draws the board natively from a
copy of them (`paseo/shared/board/`, refreshed with `npm run sync` in `paseo/`).

Drafts are saved to the core 400 ms after the last keystroke. A pin is redrawn only when its state changed, and a
region never moves an element it keeps: a free-form frame would reload its document. A pin that leaves the board stays
in place, faded and inert (`.taken`), until the page has been still for 2 s (`TAKEN_LINGER` in `src/main.ts`); any
pointer, key, scroll or focus event starts the count again.

## Layout

The page fills its panel (contract section 7): the header, then the important region (critical pins; hidden while there are
none, at most 30% of the height), the middle region (everything else) and the status region (22% of the height,
newest status first). Each region scrolls on its own. A pin is one line where it can be: summary, age, icon actions.
Links, detail, attachments and earlier wording sit folded in a small row below; the last toggle there spans the rest
of the line. A badge the agent set (blocker, default, later) is a small marker before the summary. Options are buttons
that queue at once, and on a pin with `multiple` checkboxes whose ticks make the draft, queued with the check icon (Send); on a one-click pin the check sends the typed text. Every action Enter sends has its icon, and the shortcut is named only in that tooltip; the text field is one line and grows (`field-sizing: content`). Every
text field takes the same keys: Shift+Enter starts a new line, Enter or Ctrl+Enter
sends: the answer of a decision or question, dismiss on a critical pin, done on a task, and on an approval the comment alone
(neither approve nor reject; the agent reads it). Pasted text keeps its lines.

## npm run dev

`npm run dev` serves the view behind a stub of the core API: `docs/fixtures/board.json` and a second small board, kept
in memory, with drafts, answers, seen, flush, unflush and `event: board`. `GET /api/dev` answers, so the view runs in
dev mode. Two dev-only endpoints play an agent: `POST /dev/update` with `{"pin", ...fields}` acts as `pin_update`
(revision up, `previous` kept, `changed` set, `rephrase` cleared), and `POST /dev/pin` with `{"kind", "summary", ...fields}` acts as
`pin_<kind>`, and `POST /dev/reset` loads the fixture again. The fixture board also gets the pins of
`dev/extra-pins.json` (more decisions, three of them with a badge, and statuses, so the regions scroll) unless `EXTRA=0`. `PORT`, `HOST` and
`BOARD` (another board file, without the extra pins) change the defaults.

`/dev/host.html` embeds the view and plays the host side of section 8: it answers `ready` with `hello` and the
capabilities ticked, sends `theme` and `board`, pins a new pin of any kind, and logs every message both ways. It
also plays the delivery of the bridge: "Deliver now" flushes and shows the text the agent would get, "agent idle"
flushes on every change to the board, and "sending fails" calls unflush instead.

Like the core's `serve --dev`, the dev server rebuilds on every change under `src/` or `static/` and sends
`event: reload`; an open view reloads and comes back to the same board, scroll position and expanded details.

## Dev controls

In dev mode a box in the lower left holds controls a job put there for the user to tune its parameters live. It is
taken from beads-graph with the same API, starts collapsed and remembers whether it was open. A
job adds a control with one call to `devControl` from `src/dev-controls.ts`, next to the constant it tunes:

```ts
devControl({ kind: "slider", id: "seen.delay", job: "bd-9", label: "Seen after (ms)",
  min: 0, max: 5000, step: 100, default: SEEN_DELAY, set: (v) => (SEEN_DELAY = v) });
```

`kind` is `slider`, `number` (both with `min`, `max`, `step`) or `toggle` (a boolean `default`). `set` applies a value
live; the view redraws after it. Each value persists in localStorage under its `id`; each control has a reset (↺) to
the default, and Copy values puts every value on the clipboard, one line per control (`bd-9 seen.delay = 600`),
to paste to the orchestrator.

One difference from beads-graph: the board has no issue graph, so the view can't tell when a job is closed, and every
registered control shows in dev mode. The rule stays: before a job closes, it writes the settled values into the code
as defaults and removes its `devControl` calls. The box is for trying values, not a place for settings.

Registered now, while the user tunes the compact board: the height of the critical region (at most, in %),
the height of the status region (%), the space between pins and the padding in a pin (px). They set CSS variables
(`--important-max`, `--status-height`, `--pin-gap`, `--pin-pad`) on the page. The text size (`--font-size`, 15px; every
text size is in `rem` of it) and the icon buttons (`--icon-btn` 23px, `--icon-pad` 1px, `--icon-gap` 7px) were tuned
the same way and are now defaults in `static/style.css`.

## Hostile frame check

`node dev/hostile-check.mjs <core-url> <chromium-binary>` pins hostile free-form pins on a running core (one per
way out of the frame, one that abuses the messages), opens the board in headless Chromium over CDP, clicks a link and
a button in them, and checks that no request reaches a canary server, that only the clicked submit is queued, and
that oversize saves and resizes are refused or clamped. Run it inside a memory-capped scope against
`agent-pinboard serve --dev web`; it removes its pins at the end.
