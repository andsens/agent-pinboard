// The board view (docs/contracts.md section 7): the list of boards, or one board with its pins, Go and live updates
// from /api/events. Talks to a host only through host.ts (section 8).
import * as api from "./api";
import { h, time } from "./dom";
import { mountDevControls, updateDevControls } from "./dev-controls";
import { frameTheme } from "./frame";
import { Host } from "./host";
import { answerFrom, boardTitle, draftEmpty, queuedCount, waitingCount } from "./logic";
import { type PinContext, renderPin } from "./pins";
import type { Action, Board, BoardSummary, Draft, Pin, ThemeMode } from "./types";

const root = document.getElementById("app")!;
const params = new URLSearchParams(location.search);

let boardId: string | null = params.get("board");
let board: Board | null = null;
let boards: BoardSummary[] = [];
let missing = false;
let error = "";
let goState: { busy: boolean; message: string; ok: boolean } = { busy: false, message: "", ok: true };

/** Drafts typed here and not yet seen back from the core, by pin. */
const local = new Map<string, Draft>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const ui = new Map<string, Set<string>>();
/** The rendered element of each pin and the state it was rendered from. */
const rendered = new Map<string, { el: HTMLElement; sig: string }>();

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
  goResult: (id, ok, count, message) => {
    if (id !== boardId) return;
    goState = { busy: false, ok, message: ok ? (message || `Sent ${count} answer${count === 1 ? "" : "s"}.`) : message || "Sending failed." };
    render();
  },
});

const ctx: PinContext = {
  board: "",
  get theme() {
    return theme();
  },
  draft: (pin) => local.get(pin.id) ?? pin.draft,
  editDraft,
  send,
  takeBack: (pin) => act(() => api.deleteAnswer(boardId!, pin.id)),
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
  const d: Draft = { ...(local.get(pin.id) ?? pin.draft ?? {}), ...change, revision: pin.revision };
  for (const k of Object.keys(d) as (keyof Draft)[]) if (d[k] === undefined || d[k] === "") delete d[k];
  local.set(pin.id, d);
  clearTimeout(saveTimers.get(pin.id));
  saveTimers.set(
    pin.id,
    setTimeout(() => {
      saveTimers.delete(pin.id);
      const id = boardId!;
      (draftEmpty(d) ? api.deleteDraft(id, pin.id) : api.putDraft(id, pin.id, d)).catch(showError);
    }, 400),
  );
  // The frame of an html pin keeps its own state; re-rendering would reload it.
  if (pin.kind !== "html") renderPinInPlace(pin, true);
}

function send(pin: Pin, action: Action, note?: string): void {
  const id = boardId!;
  clearTimeout(saveTimers.get(pin.id));
  saveTimers.delete(pin.id);
  const answer = answerFrom(pin, action, ctx.draft(pin), note);
  act(async () => {
    await api.putAnswer(id, pin.id, answer);
    local.delete(pin.id);
    if (pin.changed) await api.seen(id, pin.id);
  });
}

function act(f: () => Promise<unknown>): void {
  f().then(() => refresh(), showError);
}

function showError(e: unknown): void {
  error = e instanceof Error ? e.message : String(e);
  render();
}

// Seen (section 4): a changed pin that was in view while the window had focus, for a second.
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
  for (const { el } of rendered.values()) if (el.classList.contains("changed")) (observer.unobserve(el), observer.observe(el));
});

function signature(pin: Pin): string {
  const { draft, ...rest } = pin;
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
  if (pin.changed) observer.observe(el);
  rendered.set(pin.id, { el, sig });
  return el;
}

function header(): HTMLElement {
  if (!board) return h("header", { class: "bar" }, h("h1", {}, "Pinboards"));
  const queued = queuedCount(board);
  const waiting = waitingCount(board);
  const canGo = host.can("go");
  const go = h(
    "button",
    {
      class: "primary go",
      type: "button",
      disabled: !canGo || queued === 0 || goState.busy,
      title: canGo ? "Send the queued answers to the agent as one message" : "Go needs a host; answers wait until the agent takes them",
      onclick: () => {
        if (!boardId || !host.go(boardId)) return;
        goState = { busy: true, ok: true, message: "Sending…" };
        render();
      },
    },
    `Go${queued ? ` (${queued})` : ""}`,
  );
  return h(
    "header",
    { class: "bar" },
    !host.embedded || boards.length > 1 ? h("a", { href: "?", class: "back", onclick: (e: Event) => (e.preventDefault(), openBoard(null)) }, "‹ Boards") : null,
    h("h1", { title: board.id }, boardTitle(board)),
    h("span", { class: "counts" }, `${waiting} waiting · ${queued} queued`),
    h("span", { class: "spacer" }),
    goState.message ? h("span", { class: `go-message ${goState.ok ? "" : "failed"}` }, goState.message) : null,
    go,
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
const notes = h("div");
const list = h("main", { class: "pins" });
root.append(bar, notes, list);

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
  else {
    if (!host.can("go")) msgs.push(h("p", { class: "note hostless" }, "No host: answers wait here until the agent takes them. Typing “go pinboard” in the chat asks it to."));
    if (!board.pins.length) msgs.push(h("p", { class: "empty" }, "Nothing pinned."));
  }
  notes.replaceChildren(...msgs);
  const pins = boardId && board ? board.pins : [];
  for (const id of [...rendered.keys()]) {
    if (!pins.some((p) => p.id === id)) {
      rendered.get(id)!.el.remove();
      rendered.delete(id);
    }
  }
  // renderPinInPlace may swap an element, so the place is worked out after it.
  let prev: ChildNode | null = null;
  for (const pin of pins) {
    const el = renderPinInPlace(pin);
    const at: ChildNode | null = prev ? prev.nextSibling : list.firstChild;
    if (el !== at) list.insertBefore(el, at);
    prev = el;
  }
  while (prev ? prev.nextSibling : list.firstChild) (prev ? prev.nextSibling : list.firstChild)!.remove();
}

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
        if (p.answer) local.delete(p.id);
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
  goState = { busy: false, ok: true, message: "" };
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

// Live updates (section 7).
function listen(): void {
  const es = new EventSource("api/events");
  es.addEventListener("open", () => refresh());
  es.addEventListener("board", (e) => {
    try {
      if ((JSON.parse((e as MessageEvent).data) as { id?: string }).id === boardId || !boardId) refresh();
    } catch {
      refresh();
    }
  });
  es.addEventListener("boards", () => refresh());
  // Dev mode (section 7): the view was rebuilt. Come back where it was; drafts already live in the core.
  es.addEventListener("reload", () => {
    try {
      sessionStorage.setItem(RESTORE_KEY, JSON.stringify({ board: boardId, scroll: window.scrollY, ui: [...ui].map(([id, s]) => [id, [...s]]) }));
    } catch {
      // Storage blocked: reload all the same.
    }
    location.reload();
  });
}

const RESTORE_KEY = "agent-pinboard.reload";
/** Takes what a dev reload saved: expanded parts now, the scroll position after the first render of the board. */
let restoreScroll: number | null = null;
try {
  const saved = JSON.parse(sessionStorage.getItem(RESTORE_KEY) ?? "null") as { board: string | null; scroll: number; ui: [string, string[]][] } | null;
  sessionStorage.removeItem(RESTORE_KEY);
  if (saved && saved.board === boardId) {
    for (const [id, flags] of saved.ui) ui.set(id, new Set(flags));
    restoreScroll = saved.scroll;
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
  if (restoreScroll !== null) requestAnimationFrame(() => window.scrollTo(0, restoreScroll!));
  restoreScroll = null;
});
listen();
detectDev();
host.ready();
