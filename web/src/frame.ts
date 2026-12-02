// Free-form pins (contract section 5): the agent HTML in a sandboxed iframe, with window.pinboard put before it.
// The agent HTML may come from a prompt-injected agent. What keeps it inside its frame:
// - sandbox="allow-scripts": opaque origin, no forms, popups, modals or navigation of other frames;
// - the CSP in the frame: no fetch, no subresource, no worker, no nested frame, no <base>, no form target;
// - frame-src 'none' in the CSP of the view (static/index.html): the frame can't navigate itself to a URL, a data:
//   or a blob: document, whether by location, a link or a meta refresh;
// - the view takes messages only from the window of a frame on the board, caps their values, and counts a
//   submit only during a click or key press of the user in that frame.
import type { Pin, ThemeMode } from "./types";

export const PIN_SOURCE = "agent-pinboard-pin";
export const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
export const MAX_HEIGHT = 1200;
export const MIN_HEIGHT = 40;
/** The cap of the core on an html answer or draft value, in bytes of its JSON (contract section 2). */
export const VALUE_BYTES_MAX = 16 << 10;
/** A frame submits at most once in this many milliseconds. */
export const SUBMIT_INTERVAL = 1000;

/** JSON safe to put inside a script element. */
function scriptJSON(v: unknown): string {
  return JSON.stringify(v ?? null).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export interface FrameState {
  theme: ThemeMode;
  /** The draft value to start from: the one typed here if the core hasn't caught up yet, else the saved one. */
  draft: unknown;
}

/**
 * The base style of a frame: the font of the board, system colors and a small margin, so agent HTML without CSS looks
 * like the board. It comes before the agent HTML, so any rule there overrides it.
 */
export const BASE_STYLE =
  "html{font:13px/1.4 system-ui,sans-serif}body{margin:4px;background:Canvas;color:CanvasText}" +
  "button,input,select,textarea{font:inherit}";

/** The srcdoc of the frame of an html pin: the CSP first, then the base style and the API, then the agent HTML. */
export function frameDocument(pin: Pin, state: FrameState): string {
  const init = scriptJSON({
    draft: state.draft ?? null,
    answer: pin.answer?.value ?? null,
    revision: pin.revision,
    theme: state.theme,
  });
  const api = `(()=>{const s=${init};const fns={theme:[]};
const post=(type,f)=>parent.postMessage(Object.assign({source:${JSON.stringify(PIN_SOURCE)},version:1,type},f),"*");
window.pinboard={draft:s.draft,answer:s.answer,revision:s.revision,theme:s.theme,
save(value){post("save",{value})},submit(value){post("submit",{value})},
resize(height){post("resize",{height})},on(ev,fn){(fns[ev]||(fns[ev]=[])).push(fn)}};
addEventListener("message",e=>{const m=e.data;if(e.source!==parent||!m||m.source!==${JSON.stringify(PIN_SOURCE)}||m.version!==1)return;
if(m.type==="theme"&&(m.mode==="light"||m.mode==="dark")){pinboard.theme=m.mode;document.documentElement.style.colorScheme=m.mode;for(const f of fns.theme)f(m.mode)}});
document.documentElement.style.colorScheme=s.theme;
const fit=()=>post("resize",{height:Math.ceil(document.documentElement.getBoundingClientRect().height)});
addEventListener("load",()=>{fit();new ResizeObserver(fit).observe(document.documentElement)});})();`;
  // The doctype keeps the frame in standards mode; a doctype in the agent HTML after it is ignored. DNS prefetching,
  // once off, can't be turned on again by the agent HTML.
  return (
    `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}">` +
    `<meta http-equiv="x-dns-prefetch-control" content="off"><style>${BASE_STYLE}</style><script>${api}</script>${pin.html ?? ""}`
  );
}

export interface FrameEvents {
  save(value: unknown): void;
  submit(value: unknown): void;
}

/**
 * A value from a frame as the core would store it: a JSON value of at most VALUE_BYTES_MAX bytes, copied through JSON
 * so no object of the frame (a Map, a cycle, a huge buffer) goes further. undefined when it isn't one.
 */
export function jsonValue(v: unknown): unknown {
  let s: string | undefined;
  try {
    s = JSON.stringify(v);
  } catch {
    return undefined;
  }
  if (s === undefined || s.length > VALUE_BYTES_MAX || new TextEncoder().encode(s).length > VALUE_BYTES_MAX) return undefined;
  return JSON.parse(s);
}

export type FrameMessage = { type: "save" | "submit"; value: unknown } | { type: "resize"; height: number };

/** A message from a frame, read only from its own window (section 5); null for anything else. */
export function readFrameMessage(data: unknown): FrameMessage | null {
  const m = data as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || m.source !== PIN_SOURCE || m.version !== 1) return null;
  if ((m.type === "save" || m.type === "submit") && "value" in m) {
    const value = jsonValue(m.value);
    return value === undefined ? null : { type: m.type, value };
  }
  if (m.type === "resize" && typeof m.height === "number" && Number.isFinite(m.height)) {
    return { type: "resize", height: Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(m.height))) };
  }
  return null;
}

/**
 * Whether a submit from a frame counts as the user answering: they are in that frame (it has the focus of the view), the
 * view has a transient user activation, which a click or key press in the frame gives its parent too, and the frame
 * hasn't submitted within SUBMIT_INTERVAL. Browsers without navigator.userActivation are judged by focus alone.
 */
export function submitAllowed(focused: boolean, userActive: boolean | undefined, sinceLast: number): boolean {
  return focused && userActive !== false && sinceLast >= SUBMIT_INTERVAL;
}

interface Registered {
  on: FrameEvents;
  lastSubmit: number;
}
const frames = new WeakMap<HTMLIFrameElement, Registered>();
let listening = false;

/** The frame of a pin whose window sent a message; looked up at message time, as a frame can post before load. */
function frameOf(source: MessageEventSource | null): HTMLIFrameElement | undefined {
  if (!source) return undefined;
  for (const f of document.querySelectorAll<HTMLIFrameElement>("iframe.pin-frame")) if (f.contentWindow === source) return f;
  return undefined;
}

function receive(e: MessageEvent): void {
  // A sandboxed srcdoc frame has an opaque origin; its messages say "null".
  if (e.origin !== "null") return;
  const f = frameOf(e.source);
  const reg = f && frames.get(f);
  if (!f || !reg) return;
  const m = readFrameMessage(e.data);
  if (!m) {
    console.warn("pinboard: ignored a message from a free-form pin", e.data);
    return;
  }
  if (m.type === "resize") {
    // The height asked for is that of the document; the frame is border-box, so its border comes on top.
    f.style.height = `${m.height + f.offsetHeight - f.clientHeight}px`;
  } else if (m.type === "save") {
    reg.on.save(m.value);
  } else {
    const now = performance.now();
    if (!submitAllowed(document.activeElement === f, navigator.userActivation?.isActive, now - reg.lastSubmit)) {
      console.warn("pinboard: ignored a submit made without a click or key press in the frame");
      return;
    }
    reg.lastSubmit = now;
    reg.on.submit(m.value);
  }
}

/** An iframe for the pin. It stays registered while it is in the document. */
export function pinFrame(pin: Pin, state: FrameState, on: FrameEvents): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  iframe.className = "pin-frame";
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.title = pin.summary;
  iframe.srcdoc = frameDocument(pin, state);
  iframe.style.height = "160px";
  frames.set(iframe, { on, lastSubmit: -Infinity });
  if (!listening) {
    listening = true;
    window.addEventListener("message", receive);
  }
  return iframe;
}

/** Tells every open frame the theme changed. */
export function frameTheme(mode: ThemeMode): void {
  for (const f of document.querySelectorAll<HTMLIFrameElement>("iframe.pin-frame")) {
    f.contentWindow?.postMessage({ source: PIN_SOURCE, version: 1, type: "theme", mode }, "*");
  }
}
