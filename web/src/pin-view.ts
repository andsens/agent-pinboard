// One free-form pin on a page of its own (pin.html?board=<board>&pin=<pin>), for a host that draws the board itself and
// frames only the agent HTML: the native board of the Paseo plugin (docs/contracts.md sections 7 and 8). The frame is
// the same as on the board (frame.ts), under the same CSP of the page, and saves drafts and sends answers to the core
// itself. The page tells the host its height with `size`.
import * as api from "./api";
import { listenShared } from "./events";
import { frameTheme, pinFrame } from "./frame";
import { Host } from "./host";
import { answerFrom } from "./logic";
import type { Pin, ThemeMode } from "./types";

const params = new URLSearchParams(location.search);
const boardId = params.get("board") ?? "";
const pinId = params.get("pin") ?? "";
const root = document.getElementById("pin")!;

const themeParam = params.get("theme");
let theme: ThemeMode = themeParam === "light" || themeParam === "dark" ? themeParam : matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
const applyTheme = () => {
  document.documentElement.dataset.theme = theme;
  frameTheme(theme);
};
applyTheme();

const host = new Host({
  hello: () => {},
  theme: (mode) => {
    theme = mode;
    applyTheme();
  },
  board: () => {},
});

/** The pin shown and what its frame was built from: the frame is rebuilt only when the pin itself changes (section 5). */
let pin: Pin | null = null;
let built = "";
/** The value the frame saved last, until the core has it. */
let local: { value: unknown } | null = null;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

const signature = (p: Pin | null) => (p && !p.answer ? JSON.stringify([p.revision, p.rephrase ?? null, p.html]) : "");

function save(value: unknown): void {
  local = { value };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (!pin) return;
    api.putDraft(boardId, pin.id, { revision: pin.revision, value }).catch((e) => console.error("pinboard:", e));
  }, 300);
}

function submit(value: unknown): void {
  if (!pin) return;
  clearTimeout(saveTimer);
  local = null;
  const p = pin;
  api
    .putAnswer(boardId, p.id, answerFrom(p, "answer", { revision: p.revision, value }))
    .then(() => (p.changed || p.unseen ? api.seen(boardId, p.id) : undefined))
    .catch((e) => console.error("pinboard:", e));
}

function render(): void {
  const sig = signature(pin);
  if (sig === built) return;
  built = sig;
  if (!pin || pin.answer || pin.kind !== "html") return void root.replaceChildren();
  const draft = local ? local.value : (pin.draft?.value ?? null);
  root.replaceChildren(pinFrame(pin, { theme, draft }, { save, submit }));
}

async function refresh(): Promise<void> {
  try {
    const b = await api.getBoard(boardId);
    pin = b?.pins.find((p) => p.id === pinId) ?? null;
    if (pin?.draft && local && JSON.stringify(pin.draft.value) === JSON.stringify(local.value)) local = null;
    render();
  } catch (e) {
    console.error("pinboard:", e);
  }
}

// The host sizes its frame to the page.
new ResizeObserver(() => host.size(Math.ceil(root.getBoundingClientRect().height))).observe(root);

listenShared("api/events", "agent-pinboard.events", (kind, data) => {
  if (kind === "open" || kind === "boards") return void refresh();
  if (kind !== "board") return;
  try {
    if ((JSON.parse(data) as { id?: string }).id === boardId) refresh();
  } catch {
    refresh();
  }
});
refresh();
host.ready();
