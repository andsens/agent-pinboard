// Small DOM helpers. Text goes in as text nodes only.
import { icon } from "./icons";
import { type Block, type Inline, parse } from "./markdown";

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (k === "class") el.className = v === true ? "" : v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Embedded views may lack the clipboard permission; the old way still works there.
    const ta = h("textarea", { style: "position:fixed;opacity:0" });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

/** A Copy button that says Copied for a moment. */
export function copyButton(text: () => string, label = "Copy"): HTMLButtonElement {
  const b = h("button", { class: "small", type: "button" }, label);
  b.addEventListener("click", async () => {
    const ok = await copyText(text());
    b.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => (b.textContent = label), 1200);
  });
  return b;
}

/** A small copy button with an icon that turns into a check for a moment. */
export function copyIcon(text: () => string, what = "Copy"): HTMLButtonElement {
  const b = h("button", { class: "icon-btn", type: "button", title: what, "aria-label": what }, icon("copy"));
  b.addEventListener("click", async () => {
    const ok = await copyText(text());
    b.replaceChildren(icon(ok ? "check" : "x"));
    b.title = ok ? "Copied" : "Copy failed";
    setTimeout(() => (b.replaceChildren(icon("copy")), (b.title = what)), 1200);
  });
  return b;
}

function inline(nodes: Inline[]): Node[] {
  return nodes.map((n) => {
    switch (n.t) {
      case "text":
        return document.createTextNode(n.v);
      case "code":
        return h("code", {}, n.v);
      case "b":
        return h("strong", {}, ...inline(n.c));
      case "i":
        return h("em", {}, ...inline(n.c));
      case "a":
        return h("a", { href: n.href, target: "_blank", rel: "noopener noreferrer" }, ...inline(n.c));
    }
  });
}

function block(b: Block): Node {
  switch (b.t) {
    case "p":
      return h("p", {}, ...inline(b.c));
    case "h":
      return h("h4", {}, ...inline(b.c));
    case "code":
      return h("pre", {}, h("code", {}, b.v));
    case "quote":
      return h("blockquote", {}, ...b.c.map(block));
    case "list":
      return h(b.ordered ? "ol" : "ul", {}, ...b.items.map((i) => h("li", {}, ...inline(i))));
  }
}

export function markdown(src: string): HTMLElement {
  return h("div", { class: "md" }, ...parse(src).map(block));
}

export function time(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString([], { dateStyle: "short", timeStyle: "short" });
}
