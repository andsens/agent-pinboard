// Free-form pins (section 5): the agent HTML in a sandboxed iframe, with window.pinboard put before it. The full
// treatment is bd-dkvlu.6; this is the frame, the API and the messages, plainly.
import type { Pin, ThemeMode } from "./types";

export const PIN_SOURCE = "agent-pinboard-pin";
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:";
export const MAX_HEIGHT = 1200;

/** JSON safe to put inside a script element. */
function scriptJSON(v: unknown): string {
  return JSON.stringify(v ?? null).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** The srcdoc of the frame of an html pin: the CSP first, then the API, then the agent HTML. */
export function frameDocument(pin: Pin, theme: ThemeMode): string {
  const init = scriptJSON({
    draft: pin.draft?.value ?? null,
    answer: pin.answer?.value ?? null,
    revision: pin.revision,
    theme,
  });
  const api = `(()=>{const s=${init};const fns={theme:[]};
const post=(type,f)=>parent.postMessage(Object.assign({source:${JSON.stringify(PIN_SOURCE)},version:1,type},f),"*");
window.pinboard={draft:s.draft,answer:s.answer,revision:s.revision,theme:s.theme,
save(value){post("save",{value})},submit(value){post("submit",{value})},
resize(height){post("resize",{height})},on(ev,fn){(fns[ev]||(fns[ev]=[])).push(fn)}};
addEventListener("message",e=>{const m=e.data;if(e.source!==parent||!m||m.source!==${JSON.stringify(PIN_SOURCE)}||m.version!==1)return;
if(m.type==="theme"&&(m.mode==="light"||m.mode==="dark")){pinboard.theme=m.mode;document.documentElement.style.colorScheme=m.mode;for(const f of fns.theme)f(m.mode)}});
document.documentElement.style.colorScheme=s.theme;})();`;
  // The doctype keeps the frame in standards mode; a doctype in the agent HTML after it is ignored.
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>${api}</script>${pin.html ?? ""}`;
}

export interface FrameEvents {
  save(value: unknown): void;
  submit(value: unknown): void;
}

/** Messages from the frame, read only from its own window (section 5). */
export function readFrameMessage(data: unknown): { type: "save" | "submit"; value: unknown } | { type: "resize"; height: number } | null {
  const m = data as Record<string, unknown> | null;
  if (!m || typeof m !== "object" || m.source !== PIN_SOURCE || m.version !== 1) return null;
  if ((m.type === "save" || m.type === "submit") && "value" in m) return { type: m.type, value: m.value };
  if (m.type === "resize" && typeof m.height === "number" && Number.isFinite(m.height)) {
    return { type: "resize", height: Math.max(40, Math.min(MAX_HEIGHT, Math.round(m.height))) };
  }
  return null;
}

const handlers = new WeakMap<HTMLIFrameElement, FrameEvents>();
let listening = false;

/** The frame of a pin whose window sent a message; looked up at message time, as a frame can post before load. */
function frameOf(source: MessageEventSource | null): HTMLIFrameElement | undefined {
  if (!source) return undefined;
  for (const f of document.querySelectorAll<HTMLIFrameElement>("iframe.pin-frame")) if (f.contentWindow === source) return f;
  return undefined;
}

/** An iframe for the pin. It stays registered while it is in the document. */
export function pinFrame(pin: Pin, theme: ThemeMode, on: FrameEvents): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  iframe.className = "pin-frame";
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.title = pin.summary;
  iframe.srcdoc = frameDocument(pin, theme);
  iframe.style.height = "160px";
  handlers.set(iframe, on);
  if (!listening) {
    listening = true;
    window.addEventListener("message", (e) => {
      const f = frameOf(e.source);
      const on = f && handlers.get(f);
      const m = on && readFrameMessage(e.data);
      if (!f || !on || !m) return;
      if (m.type === "resize") f.style.height = `${m.height}px`;
      else on[m.type](m.value);
    });
  }
  return iframe;
}

/** Tells every open frame the theme changed. */
export function frameTheme(mode: ThemeMode): void {
  for (const f of document.querySelectorAll<HTMLIFrameElement>("iframe.pin-frame")) {
    f.contentWindow?.postMessage({ source: PIN_SOURCE, version: 1, type: "theme", mode }, "*");
  }
}
