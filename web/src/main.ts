// The board view (docs/contracts.md section 7): the list of boards, or one board with its pins and live updates
// from /api/events. Talks to a host only through host.ts (section 8).
import * as api from "./api";
import { h, time } from "./dom";
import { devControl, mountDevControls, updateDevControls } from "./dev-controls";
import { listenShared } from "./events";
import { frameTheme } from "./frame";
import { icon } from "./icons";
import { Host } from "./host";
import { ACTION_LABEL, ago, answerFrom, canSend, boardTitle, draftEmpty, queuedCount, type Section, sections, shownDraft, waitingCount } from "./logic";
import { type PinContext, renderPin } from "./pins";
import type { Action, Board, BoardSummary, Draft, Pin, ThemeMode } from "./types";

const root = document.getElementById("app")!;
const params = new URLSearchParams(location.search);

let boardId: string | null = params.get("board");
let board: Board | null = null;
let boards: BoardSummary[] = [];
let missing = false;
let error = "";

/** Drafts typed here and not yet seen back from the core, by pin. */
const local = new Map<string, Draft>();
/** Pins whose queued answer a tick is taking back, so a refresh in between keeps the new ticks. */
const redrafting = new Set<string>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const ui = new Map<string, Set<string>>();
/** The rendered element of each pin and the state it was rendered from. */
const rendered = new Map<string, { el: HTMLElement; sig: string; report: boolean }>();
/**
 * Pins that left the board (taken or removed), kept in place, faded and inert, until the page has seen no
 * interaction for TAKEN_LINGER ms. Removing them at once moved the pins below under the pointer, so a click meant for
 * one landed on the next (the user, 2026-12-02).
 */
const ghosts = new Map<string, HTMLElement>();
const TAKEN_LINGER = 2000;
let ghostTimer: ReturnType<typeof setTimeout> | undefined;
function holdGhosts(): void {
  if (!ghosts.size) return;
  clearTimeout(ghostTimer);
  ghostTimer = setTimeout(dropGhosts, TAKEN_LINGER);
}
function dropGhosts(): void {
  clearTimeout(ghostTimer);
  for (const el of ghosts.values()) el.remove();
  ghosts.clear();
}
for (const type of ["pointerdown", "pointermove", "keydown", "wheel", "focusin"]) addEventListener(type, holdGhosts, { capture: true, passive: true });

/** A pin the view reports seen: changed, or new (section 4). */
const toReport = (pin: Pin): boolean => !!(pin.changed || pin.unseen);

// Theme: the URL, then the host, else the browser.
const themeParam = params.get("theme");
const media = matchMedia("(prefers-color-scheme: dark)");
let hostTheme: ThemeMode | null = null;
const theme = (): ThemeMode => (themeParam === "light" || themeParam === "dark" ? themeParam : (hostTheme ?? (media.matches ? "dark" : "light")));
function applyTheme(): void {
  const t = theme();
  if (document.documentElement.dataset.theme === t) return;
  document.documentElement.dataset.theme = t;
  frameTheme(t);
}
media.addEventListener("change", applyTheme);
applyTheme();

const host = new Host({
  hello: () => render(true),
  theme: (mode) => {
    hostTheme = mode;
    applyTheme();
  },
  board: (id) => openBoard(id),
});

const ctx: PinContext = {
  board: "",
  get theme() {
    return theme();
  },
  draft: (pin) => {
    // A queued pin with several options shows the queued set ticked, until a tick takes it back. The pin of a kept
    // element can predate the draft the core now has, so the board's current copy counts.
    return local.get(pin.id) ?? shownDraft(board?.pins.find((p) => p.id === pin.id) ?? pin);
  },
  editDraft,
  send,
  takeBack: (pin) => act(() => api.deleteAnswer(boardId!, pin.id)),
  redraft: (pin, d) => {
    const id = boardId!;
    local.set(pin.id, d);
    redrafting.add(pin.id);
    renderPinInPlace(pin, true);
    act(async () => {
      try {
        await api.deleteAnswer(id, pin.id);
        await (draftEmpty(d) ? api.deleteDraft(id, pin.id) : api.putDraft(id, pin.id, d));
      } finally {
        redrafting.delete(pin.id);
      }
    });
  },
  openLink: (l) => host.openLink(l),
  openSession: (a) => host.openSession(a),
  get canOpenLink() {
    return host.can("open-link");
  },
  get canOpenSession() {
    return host.can("open-session");
  },
  ui,
  rerender: (pin) => renderPinInPlace(pin, true),
};

/**
 * A change to the draft of a pin. Editing makes the draft current: it is written against the wording on screen
 * now, so it takes the revision of the pin (contract section 4 leaves this open).
 */
function editDraft(pin: Pin, change: Partial<Draft>): void {
  const d: Draft = { ...(ctx.draft(pin) ?? {}), ...change, revision: pin.revision };
  for (const k of Object.keys(d) as (keyof Draft)[]) if (d[k] === undefined || d[k] === "") delete d[k];
  local.set(pin.id, d);
  clearTimeout(saveTimers.get(pin.id));
  saveTimers.set(pin.id, setTimeout(() => saveDraft(pin), 400));
  // The frame of an html pin keeps its own state; re-rendering would reload it. Only its check follows the value.
  if (pin.kind !== "html") renderPinInPlace(pin, true);
  else {
    const b = rendered.get(pin.id)?.el.querySelector<HTMLButtonElement>(".act-answer");
    const why = canSend(pin, "answer", d);
    if (b) (b.disabled = !!why), (b.title = b.ariaLabel = why ? `${ACTION_LABEL.answer} (${why})` : ACTION_LABEL.answer);
  }
}

/** Saves the draft of a pin to the core now, when a save is still waiting. */
function saveDraft(pin: Pin): void {
  if (!saveTimers.has(pin.id)) return;
  clearTimeout(saveTimers.get(pin.id));
  saveTimers.delete(pin.id);
  const d = local.get(pin.id);
  if (!d) return;
  const id = boardId!;
  (draftEmpty(d) ? api.deleteDraft(id, pin.id) : api.putDraft(id, pin.id, d)).catch(showError);
}

function send(pin: Pin, action: Action, from?: Draft): void {
  const id = boardId!;
  clearTimeout(saveTimers.get(pin.id));
  saveTimers.delete(pin.id);
  const answer = answerFrom(pin, action, from ?? ctx.draft(pin));
  act(async () => {
    await api.putAnswer(id, pin.id, answer);
    local.delete(pin.id);
    if (toReport(pin)) await api.seen(id, pin.id);
  });
}

function act(f: () => Promise<unknown>): void {
  f().then(() => refresh(), showError);
}

function showError(e: unknown): void {
  error = e instanceof Error ? e.message : String(e);
  render();
}

// Seen (section 4): a changed or new pin that was in view while the window had focus, for a second.
const seenTimers = new Map<string, ReturnType<typeof setTimeout>>();
const observer = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      const id = (e.target as HTMLElement).dataset.pin!;
      if (e.isIntersecting && document.hasFocus()) {
        if (!seenTimers.has(id)) seenTimers.set(id, setTimeout(() => markSeen(id), 1000));
      } else {
        clearTimeout(seenTimers.get(id));
        seenTimers.delete(id);
      }
    }
  },
  { threshold: 0.6 },
);
function markSeen(id: string): void {
  seenTimers.delete(id);
  const el = rendered.get(id)?.el;
  if (!boardId || !el?.isConnected || !document.hasFocus()) return;
  api.seen(boardId, id).catch(showError);
}
window.addEventListener("focus", () => {
  // Re-observe so pins already in view count from now.
  for (const { el, report } of rendered.values()) if (report) (observer.unobserve(el), observer.observe(el));
});

function signature(pin: Pin): string {
  // `unseen` draws nothing; clearing it must not rebuild the pin (a free-form frame would reload).
  const { draft, unseen: _unseen, ...rest } = pin;
  const d = local.has(pin.id) ? local.get(pin.id) : draft;
  // A free-form frame keeps its own state and hears the theme by message: a draft it saved, or a new theme, must not
  // rebuild it. Only the revision of the draft shows outside the frame.
  if (pin.kind === "html") return JSON.stringify([rest, d?.revision, [...(ui.get(pin.id) ?? [])], host.caps.size]);
  return JSON.stringify([rest, d, [...(ui.get(pin.id) ?? [])], host.caps.size, theme()]);
}

/** Renders one pin again, keeping focus and caret in the box they were in. */
function renderPinInPlace(pin: Pin, force = false): HTMLElement {
  const old = rendered.get(pin.id);
  const sig = signature(pin);
  if (old && !force && old.sig === sig) return old.el;
  ctx.board = boardId ?? "";
  const el = renderPin(pin, ctx);
  if (old?.el.isConnected) {
    const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const key = active && old.el.contains(active) ? active.dataset.key : undefined;
    const sel = key ? [active!.selectionStart, active!.selectionEnd] : null;
    observer.unobserve(old.el);
    old.el.replaceWith(el);
    if (key) {
      const box = el.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-key="${CSS.escape(key)}"]`);
      box?.focus();
      if (box && sel) box.setSelectionRange(sel[0] ?? null, sel[1] ?? null);
    }
  }
  const report = toReport(pin);
  if (report) observer.observe(el);
  rendered.set(pin.id, { el, sig, report });
  return el;
}

function header(): HTMLElement {
  if (!board) return h("header", { class: "bar" }, h("h1", {}, "Pinboards"));
  const queued = queuedCount(board);
  const waiting = waitingCount(board);
  return h(
    "header",
    { class: "bar" },
    !host.embedded || boards.length > 1 ? h("a", { href: "?", class: "back", onclick: (e: Event) => (e.preventDefault(), openBoard(null)) }, "‹ Boards") : null,
    h("h1", { title: board.id }, boardTitle(board)),
    h(
      "span",
      { class: "counts", title: "A queued answer goes to the agent when it is idle; until then it can be taken back." },
      `${waiting} waiting · ${queued} queued`,
    ),
  );
}

function boardList(): HTMLElement {
  if (!boards.length) return h("p", { class: "empty" }, "No boards yet. An agent makes one with its first pin.");
  return h(
    "ul",
    { class: "boards" },
    ...boards.map((b) =>
      h(
        "li",
        {},
        h("a", { href: `?board=${encodeURIComponent(b.id)}`, onclick: (e: Event) => (e.preventDefault(), openBoard(b.id)) }, boardTitle(b)),
        h("span", { class: "meta" }, `${b.pins} pins · ${b.queued} queued · ${time(b.updatedAt)}${b.owner ? "" : " · no owner"}`),
        h(
          "button",
          {
            class: "small secondary",
            type: "button",
            onclick: () => {
              if (confirm(`Delete board ${boardTitle(b)} with all its pins and queued answers?`)) act(() => api.deleteBoard(b.id));
            },
          },
          "Delete",
        ),
      ),
    ),
  );
}

const bar = h("div", { class: "top" });
const notes = h("div", { class: "notes" });
/** The three regions of a board, each its own scroll container: critical pins, the rest, status. */
const regions: Record<Section, HTMLElement> = {
  important: h("section", { class: "region region-important pins", "aria-label": "Critical", hidden: true }),
  main: h("main", { class: "region region-main pins" }),
  status: h("section", { class: "region region-status pins", "aria-label": "Status", hidden: true }),
};
/** Dismisses every status pin that has no answer yet, like the dismiss button of each. */
const clearStatus = h("button", { class: "small secondary clear-status", type: "button", title: "Dismiss every status pin", onclick: () => {
  const id = boardId!;
  const open = sections(board?.pins ?? []).status.filter((p) => !p.answer);
  act(() => Promise.all(open.map((p) => api.putAnswer(id, p.id, answerFrom(p, "dismiss", undefined)))));
} }, "Clear all");
const statusDock = h("div", { class: "status-dock", hidden: true }, clearStatus, regions.status);
root.append(bar, notes, regions.important, regions.main, statusDock);

// Region sizes and pin spacing, as CSS variables. Dev controls while the user tunes them.
const LAYOUT = { importantMax: 30, statusMax: 22, gap: 6, pad: 6 };
const css = (name: string, v: string) => document.documentElement.style.setProperty(name, v);
const JOB = "compact-board";
devControl({ kind: "slider", id: "region.important.max", job: JOB, label: "Critical region, max height (%)", min: 10, max: 60, step: 1, default: LAYOUT.importantMax, set: (v) => css("--important-max", `${v}%`) });
devControl({ kind: "slider", id: "region.status.max", job: JOB, label: "Status region, max height (%)", min: 8, max: 50, step: 1, default: LAYOUT.statusMax, set: (v) => css("--status-max", `${v}%`) });
devControl({ kind: "slider", id: "pin.gap", job: JOB, label: "Space between pins (px)", min: 0, max: 16, step: 1, default: LAYOUT.gap, set: (v) => css("--pin-gap", `${v}px`) });
devControl({ kind: "slider", id: "pin.pad", job: JOB, label: "Padding in a pin (px)", min: 2, max: 14, step: 1, default: LAYOUT.pad, set: (v) => css("--pin-pad", `${v}px`) });

/**
 * Places the pins of one region in order, moving no element it keeps in place. A ghost stays right after the pin it
 * followed before.
 */
function place(region: HTMLElement, pins: Pin[]): void {
  // renderPinInPlace may swap an element, so the place is worked out after it.
  const els = pins.map((p) => renderPinInPlace(p));
  const after = new Map<string | null, HTMLElement[]>();
  let anchor: string | null = null;
  for (const child of region.children) {
    const id = (child as HTMLElement).dataset.pin ?? null;
    if (id && ghosts.get(id) === child) after.set(anchor, [...(after.get(anchor) ?? []), child as HTMLElement]);
    else anchor = id;
  }
  const order = [...(after.get(null) ?? [])];
  pins.forEach((p, i) => order.push(els[i]!, ...(after.get(p.id) ?? [])));
  let prev: ChildNode | null = null;
  for (const el of order) {
    const at: ChildNode | null = prev ? prev.nextSibling : region.firstChild;
    if (el !== at) region.insertBefore(el, at);
    prev = el;
  }
  while (prev ? prev.nextSibling : region.firstChild) (prev ? prev.nextSibling : region.firstChild)!.remove();
}

/**
 * Draws the page. Pins whose state didn't change keep their element, and the list moves no element it keeps: a
 * free-form frame reloads its document when it moves.
 */
function render(all = false): void {
  if (all) rendered.clear();
  bar.replaceChildren(header());
  const msgs: Node[] = [];
  if (error) msgs.push(h("div", { class: "error", role: "alert" }, error, " ", h("button", { class: "small", type: "button", onclick: () => ((error = ""), render()) }, "Close")));
  if (!boardId) msgs.push(boardList());
  else if (missing) msgs.push(h("p", { class: "empty" }, `Board ${boardId} is gone.`));
  else if (!board) msgs.push(h("p", { class: "empty" }, "Loading…"));
  else if (!board.pins.some((p) => p.kind !== "status" && p.kind !== "critical")) msgs.push(h("p", { class: "empty" }, "Nothing waiting on you."));
  // The board list stands in the notes, which then take the space of the regions.
  const onBoard = !!(boardId && board);
  notes.replaceChildren(...msgs);
  root.classList.toggle("listing", !onBoard);
  const pins = onBoard ? board!.pins : [];
  for (const [id, el] of [...ghosts]) {
    // Back on the board: it gets a fresh element.
    if (pins.some((p) => p.id === id)) (el.remove(), ghosts.delete(id));
  }
  let left = false;
  for (const id of [...rendered.keys()]) {
    if (!pins.some((p) => p.id === id)) {
      const { el } = rendered.get(id)!;
      rendered.delete(id);
      observer.unobserve(el);
      clearTimeout(seenTimers.get(id));
      seenTimers.delete(id);
      if (!onBoard || !el.isConnected) {
        el.remove();
        continue;
      }
      el.classList.add("taken");
      el.inert = true;
      el.append(h("div", { class: "taken-mark", role: "img", "aria-label": "Out of the queue" }, icon("sent")));
      ghosts.set(id, el);
      left = true;
    }
  }
  // Only a pin leaving starts the count again; a redraw from an agent update is no interaction.
  if (left) holdGhosts();
  const s = sections(pins);
  place(regions.important, s.important);
  place(regions.main, s.main);
  place(regions.status, s.status);
  // Critical pins take space only while there are some; the status region stays on a board.
  regions.important.hidden = !s.important.length;
  statusDock.hidden = !onBoard;
  regions.status.hidden = !onBoard;
  clearStatus.hidden = !s.status.some((p) => !p.answer);
}

// Ages run on without a redraw.
setInterval(() => {
  for (const t of document.querySelectorAll<HTMLTimeElement>("time.age[datetime]")) t.textContent = ago(t.dateTime);
}, 30_000);

async function refresh(): Promise<void> {
  try {
    if (boardId) {
      const b = await api.getBoard(boardId);
      missing = !b;
      board = b;
      for (const p of b?.pins ?? []) {
        // A local draft the core has caught up with goes; the core is the source again.
        const l = local.get(p.id);
        if (l && !saveTimers.has(p.id) && JSON.stringify(l) === JSON.stringify(p.draft ?? {})) local.delete(p.id);
        // A queued pin shows its answer, apart from one whose tick is taking the answer back right now.
        if (p.answer && !redrafting.has(p.id)) local.delete(p.id);
      }
      if (host.embedded) boards = await api.listBoards().catch(() => boards);
    } else {
      board = null;
      boards = await api.listBoards();
    }
    document.title = board ? `${boardTitle(board)} · pinboard` : "Pinboards";
    render();
  } catch (e) {
    showError(e);
  }
}

function openBoard(id: string | null): void {
  if (id === boardId) return;
  boardId = id;
  board = null;
  missing = false;
  dropGhosts();
  local.clear();
  rendered.clear();
  ui.clear();
  const url = new URL(location.href);
  if (id) url.searchParams.set("board", id);
  else url.searchParams.delete("board");
  history.pushState(null, "", url);
  render();
  refresh();
}

window.addEventListener("popstate", () => {
  const id = new URLSearchParams(location.search).get("board");
  boardId = null;
  openBoard(id);
});

// Live updates (section 7), over one stream that every view of this core in the browser shares (events.ts).
function listen(): void {
  listenShared("api/events", "agent-pinboard.events", (kind, data) => {
    if (kind === "open" || kind === "boards") refresh();
    else if (kind === "board") {
      try {
        if ((JSON.parse(data) as { id?: string }).id === boardId || !boardId) refresh();
      } catch {
        refresh();
      }
    } else if (kind === "reload") {
      // Dev mode (section 7): the view was rebuilt. Come back where it was; drafts already live in the core.
      try {
        sessionStorage.setItem(RESTORE_KEY, JSON.stringify({ board: boardId, scroll: scrollState(), ui: [...ui].map(([id, s]) => [id, [...s]]) }));
      } catch {
        // Storage blocked: reload all the same.
      }
      location.reload();
    }
  });
}

const RESTORE_KEY = "agent-pinboard.reload";
/** Takes what a dev reload saved: expanded parts now, the scroll position after the first render of the board. */
let restoreScroll: Record<Section, number> | null = null;
const scrollState = (): Record<Section, number> => ({ important: regions.important.scrollTop, main: regions.main.scrollTop, status: regions.status.scrollTop });
try {
  const saved = JSON.parse(sessionStorage.getItem(RESTORE_KEY) ?? "null") as { board: string | null; scroll: Record<Section, number>; ui: [string, string[]][] } | null;
  sessionStorage.removeItem(RESTORE_KEY);
  if (saved && saved.board === boardId) {
    for (const [id, flags] of saved.ui) ui.set(id, new Set(flags));
    if (saved.scroll && typeof saved.scroll === "object") restoreScroll = saved.scroll;
  }
} catch {
  // Nothing to restore.
}

/** Dev mode: the core or the dev server answers GET api/dev; without it, 404. */
async function detectDev(): Promise<void> {
  mountDevControls(document.body, () => render(true));
  try {
    updateDevControls((await fetch("api/dev")).ok);
  } catch {
    updateDevControls(false);
  }
}

render();
refresh().then(() => {
  const r = restoreScroll;
  if (r) requestAnimationFrame(() => (Object.keys(regions) as Section[]).forEach((k) => (regions[k].scrollTop = r[k] ?? 0)));
  restoreScroll = null;
});
listen();
detectDev();
host.ready();
