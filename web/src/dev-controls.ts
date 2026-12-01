// The dev controls box, taken from beads-graph (bd-fal.78 there): a job drops sliders, toggles and number fields in
// here for the user to tune its parameters live, in dev mode only. Each control names its job, a br issue. The board
// has no issue graph, so every registered control shows in dev mode; outside dev mode the code default applies. One
// call to devControl per control; values persist per control in localStorage. Once the user has settled on the values,
// the job writes them into the code as defaults and removes its devControl calls before it closes.
// See web/README.md, "Dev controls".

interface Base<T> {
  /** Unique and stable: the localStorage key and the name in the copied values, e.g. "arch.eye". */
  id: string;
  label: string;
  /** The br issue this control belongs to, named in the copied values. */
  job: string;
  default: T;
  /** Applies a value live; called with the stored value while the control shows, with `default` otherwise. */
  set: (v: T) => void;
}
export interface SliderControl extends Base<number> {
  kind: "slider" | "number";
  min: number;
  max: number;
  step: number;
}
export interface ToggleControl extends Base<boolean> {
  kind: "toggle";
}
export type Control = SliderControl | ToggleControl;
type Value = number | boolean;

const PREFIX = "agent-pinboard.dev.control.";
const OPEN_KEY = "agent-pinboard.dev.controls.open";

const controls: Control[] = [];
/** The value applied last per control, to call `set` only on a change. */
const applied = new Map<string, Value>();
let dev = false;
let onChange: () => void = () => {};
let box: HTMLElement | undefined;

/** Registers a control. Call once per control at module load, beside the constant it tunes. */
export function devControl(c: Control): void {
  if (controls.some((o) => o.id === c.id)) throw new Error(`dev control ${c.id} registered twice`);
  controls.push(c);
  if (box) sync();
}

/** The value a control applies: the stored one while it shows and the stored one fits, the code's default otherwise. */
export function valueOf(c: Control, showing: boolean, stored: unknown): Value {
  if (!showing) return c.default;
  if (c.kind === "toggle") return typeof stored === "boolean" ? stored : c.default;
  return typeof stored === "number" && Number.isFinite(stored) ? Math.min(c.max, Math.max(c.min, stored)) : c.default;
}

/** The current values as text to paste to the orchestrator: one line per control, grouped by job. */
export function valuesText(list: readonly { id: string; job: string; value: Value; default: Value }[]): string {
  return list.map((c) => `${c.job} ${c.id} = ${c.value}${c.value === c.default ? " (default)" : ""}`).join("\n");
}

function stored(id: string): unknown {
  try {
    const raw = localStorage.getItem(PREFIX + id);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function store(id: string, v: Value | undefined): void {
  try {
    if (v === undefined) localStorage.removeItem(PREFIX + id);
    else localStorage.setItem(PREFIX + id, JSON.stringify(v));
  } catch {
    // Storage full or blocked: the value still applies for this page.
  }
}

function apply(c: Control, v: Value): void {
  if (applied.get(c.id) === v) return;
  applied.set(c.id, v);
  (c.set as (v: Value) => void)(v);
  onChange();
}

/** Puts the box on the page; `changed` redraws after a value changes. */
export function mountDevControls(host: HTMLElement, changed: () => void): void {
  onChange = changed;
  if (box) return;
  box = document.createElement("div");
  box.id = "dev-controls";
  box.hidden = true;
  host.append(box);
  sync();
}

/** Tells the box whether the view runs in dev mode; it shows, hides and applies values. */
export function updateDevControls(devMode: boolean): void {
  dev = devMode;
  sync();
}

function sync(): void {
  const showing = dev ? controls : [];
  for (const c of controls) apply(c, valueOf(c, showing.includes(c), stored(c.id)));
  if (box) render(box, showing);
}

function render(root: HTMLElement, showing: Control[]): void {
  root.replaceChildren();
  root.hidden = showing.length === 0;
  if (!showing.length) return;
  // Collapsed until opened (the user: "Needs to be collapsible though"), then as it was left.
  let open = false;
  try {
    open = localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    // Collapsed.
  }
  const head = document.createElement("button");
  head.className = "head";
  head.setAttribute("aria-expanded", String(open));
  head.title = open ? "Collapse the dev controls" : "Open the dev controls";
  head.textContent = `${open ? "▾" : "▸"} Dev controls (${showing.length})`;
  head.addEventListener("click", () => {
    try {
      localStorage.setItem(OPEN_KEY, open ? "0" : "1");
    } catch {
      // Stays as it is for this page.
    }
    render(root, showing);
  });
  root.append(head);
  root.classList.toggle("open", open);
  if (!open) return;

  const body = document.createElement("div");
  body.className = "body";
  let job: string | undefined;
  for (const c of [...showing].sort((a, b) => (a.job < b.job ? -1 : a.job > b.job ? 1 : 0))) {
    if (c.job !== job) {
      job = c.job;
      const h = document.createElement("div");
      h.className = "job";
      h.textContent = job;
      body.append(h);
    }
    body.append(row(c, () => render(root, showing)));
  }
  const foot = document.createElement("div");
  foot.className = "foot";
  const copy = document.createElement("button");
  copy.className = "secondary";
  copy.textContent = "Copy values";
  copy.title = "Copy every value shown, to paste to the orchestrator";
  copy.addEventListener("click", () => {
    const text = valuesText(showing.map((c) => ({ id: c.id, job: c.job, value: applied.get(c.id) ?? c.default, default: c.default })));
    if (!navigator.clipboard) window.prompt("Copy the values:", text);
    else navigator.clipboard.writeText(text).then(() => flash(copy, "Copied"), () => window.prompt("Copy the values:", text));
  });
  foot.append(copy);
  body.append(foot);
  root.append(body);
}

function flash(b: HTMLButtonElement, text: string): void {
  const was = b.textContent;
  b.textContent = text;
  setTimeout(() => (b.textContent = was), 1200);
}

function row(c: Control, rerender: () => void): HTMLElement {
  const el = document.createElement("div");
  el.className = "control";
  const label = document.createElement("label");
  const name = document.createElement("span");
  name.textContent = c.label;
  const value = document.createElement("code");
  const now = applied.get(c.id) ?? c.default;
  value.textContent = String(now);
  const reset = document.createElement("button");
  reset.className = "icon reset";
  reset.textContent = "↺";
  reset.title = `Reset to ${c.default}`;
  reset.disabled = now === c.default && stored(c.id) === undefined;
  reset.addEventListener("click", () => {
    store(c.id, undefined);
    apply(c, c.default);
    rerender();
  });
  const top = document.createElement("div");
  top.className = "top";
  top.append(name, value, reset);
  const input = document.createElement("input");
  if (c.kind === "toggle") {
    input.type = "checkbox";
    input.checked = now as boolean;
    input.addEventListener("change", () => {
      store(c.id, input.checked);
      apply(c, input.checked);
      value.textContent = String(input.checked);
      reset.disabled = false;
    });
    label.append(input, top);
    el.classList.add("toggle");
  } else {
    input.type = c.kind === "slider" ? "range" : "number";
    input.min = String(c.min);
    input.max = String(c.max);
    input.step = String(c.step);
    input.value = String(now);
    input.addEventListener("input", () => {
      const v = Number(input.value);
      if (input.value === "" || !Number.isFinite(v)) return;
      const w = Math.min(c.max, Math.max(c.min, v));
      store(c.id, w);
      apply(c, w);
      value.textContent = String(w);
      reset.disabled = false;
    });
    label.append(top, input);
  }
  el.append(label);
  return el;
}
