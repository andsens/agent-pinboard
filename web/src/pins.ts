// One pin on the board: kind, summary, links, folded detail, the controls of its kind, the draft and the queued
// state (docs/contracts.md sections 2, 4 and 7).
import { attachmentURL } from "./api";
import { copyButton, h, markdown, time } from "./dom";
import { pinFrame } from "./frame";
import { ACTION_LABEL, ACTIONS, canSend, isBehind, KIND_LABEL, queuedLine, TEXT_CAP, OUTPUT_CAP } from "./logic";
import type { Action, Attachment, Draft, Link, Pin, ThemeMode, Wording } from "./types";

/** What a pin needs from the board around it. */
export interface PinContext {
  board: string;
  theme: ThemeMode;
  draft(pin: Pin): Draft | undefined;
  editDraft(pin: Pin, change: Partial<Draft>): void;
  send(pin: Pin, action: Action, note?: string): void;
  takeBack(pin: Pin): void;
  openLink(link: Link): boolean;
  openSession(agent: string): boolean;
  canOpenLink: boolean;
  canOpenSession: boolean;
  /** UI state kept across re-renders, by pin: `detail`, `earlier`, `rephrase`. */
  ui: Map<string, Set<string>>;
  rerender(pin: Pin): void;
}

function flag(ctx: PinContext, pin: Pin, f: string): boolean {
  return ctx.ui.get(pin.id)?.has(f) ?? false;
}

function toggle(ctx: PinContext, pin: Pin, f: string, on?: boolean): void {
  const s = ctx.ui.get(pin.id) ?? new Set<string>();
  if (on ?? !s.has(f)) s.add(f);
  else s.delete(f);
  ctx.ui.set(pin.id, s);
}

export function renderPin(pin: Pin, ctx: PinContext): HTMLElement {
  const d = ctx.draft(pin);
  const classes = ["pin", `kind-${pin.kind}`];
  if (pin.answer) classes.push("queued");
  if (pin.changed) classes.push("changed");
  const el = h("article", { class: classes.join(" "), id: `pin-${pin.id}`, "data-pin": pin.id });

  el.append(
    h(
      "header",
      {},
      h("span", { class: "kind" }, KIND_LABEL[pin.kind]),
      pin.changed ? h("span", { class: "badge changed-badge", title: `Reworded at revision ${pin.revision}` }, "Reworded") : null,
      h("span", { class: "meta" }, [pin.from.name, time(pin.updatedAt)].filter(Boolean).join(" · ")),
      h("span", { class: "pin-id" }, pin.id),
    ),
    h("p", { class: "summary" }, pin.summary),
  );

  if (pin.kind === "question" && pin.source) el.append(sourceLine(pin.source, ctx));
  if (pin.links?.length) el.append(h("div", { class: "links" }, ...pin.links.map((l) => linkEl(l, ctx))));
  if (pin.detail) el.append(detailEl(pin, ctx));
  if (pin.previous && (pin.changed || isBehind(d, pin) || isBehind(pin.answer, pin))) el.append(earlierEl(pin, ctx));
  if (pin.rephrase) {
    el.append(
      h("p", { class: "note rephrase-pending" }, "Rephrase asked", pin.rephrase.note ? `: “${pin.rephrase.note}”` : "", ". Waiting for the new wording."),
    );
  }
  if (pin.kind === "approval" && pin.attachments?.length) el.append(attachmentsEl(pin, ctx));
  if (pin.kind === "task" && pin.command) {
    el.append(h("div", { class: "command" }, h("pre", {}, h("code", {}, pin.command)), copyButton(() => pin.command ?? "")));
  }

  if (pin.answer) {
    el.append(queuedEl(pin, ctx));
    return el;
  }
  if (isBehind(d, pin)) {
    el.append(h("p", { class: "note behind" }, `Your draft was written against revision ${d!.revision}; the pin is at ${pin.revision} now.`));
  }
  if (pin.kind === "html") el.append(frameEl(pin, ctx));
  else el.append(...inputs(pin, d, ctx));
  el.append(actionsEl(pin, d, ctx));
  return el;
}

function sourceLine(src: NonNullable<Pin["source"]>, ctx: PinContext): HTMLElement {
  const who = src.name ? `${src.name} (${src.agent.slice(0, 8)})` : src.agent;
  return h(
    "p",
    { class: "source" },
    "Relayed from ",
    ctx.canOpenSession
      ? h("button", { class: "link", type: "button", title: src.agent, onclick: () => ctx.openSession(src.agent) }, who)
      : h("span", { title: src.agent }, who),
    src.transcript ? " · " : "",
    src.transcript ? linkEl({ kind: "transcript", target: src.transcript, label: "transcript" }, ctx) : null,
  );
}

export function linkEl(l: Link, ctx: PinContext): HTMLElement {
  const label = l.label || l.target;
  if (l.kind === "url" && /^https?:\/\//i.test(l.target)) {
    return h("a", { class: "pin-link", href: l.target, target: "_blank", rel: "noopener noreferrer", title: l.target }, label);
  }
  if (ctx.canOpenLink) {
    return h("button", { class: "pin-link link", type: "button", title: `${l.kind}: ${l.target}`, onclick: () => ctx.openLink(l) }, label);
  }
  return h(
    "span",
    { class: "pin-link plain", title: `${l.kind}: ${l.target}` },
    l.label ? `${l.label} ` : "",
    h("code", {}, l.target),
    " ",
    copyButton(() => l.target),
  );
}

function detailEl(pin: Pin, ctx: PinContext): HTMLElement {
  const det = h("details", { class: "detail", open: flag(ctx, pin, "detail") }, h("summary", {}, "Details"), markdown(pin.detail ?? ""));
  det.addEventListener("toggle", () => toggle(ctx, pin, "detail", det.open));
  return det;
}

/** The wording before the latest update, folded (section 4). */
function earlierEl(pin: Pin, ctx: PinContext): HTMLElement {
  const prev = pin.previous!;
  const det = h("details", { class: "earlier", open: flag(ctx, pin, "earlier") }, h("summary", {}, `Earlier wording (revision ${prev.revision})`));
  det.append(...wordingEls(prev));
  det.addEventListener("toggle", () => toggle(ctx, pin, "earlier", det.open));
  return det;
}

function wordingEls(w: Wording): Node[] {
  const out: Node[] = [];
  if (w.summary) out.push(h("p", { class: "summary old" }, w.summary));
  if (w.detail) out.push(markdown(w.detail));
  if (w.options?.length) out.push(h("ul", {}, ...w.options.map((o) => h("li", {}, o.label, o.description ? ` · ${o.description}` : ""))));
  if (w.command) out.push(h("pre", {}, h("code", {}, w.command)));
  return out;
}

function attachmentsEl(pin: Pin, ctx: PinContext): HTMLElement {
  return h("div", { class: "attachments" }, ...(pin.attachments ?? []).map((a, n) => attachmentEl(pin, a, n, ctx)));
}

function attachmentEl(pin: Pin, a: Attachment, n: number, ctx: PinContext): HTMLElement {
  const det = h("details", { class: `attachment att-${a.type}`, open: !flag(ctx, pin, `att${n}`) }, h("summary", {}, a.name));
  det.addEventListener("toggle", () => toggle(ctx, pin, `att${n}`, !det.open));
  if (a.type === "image") {
    const src = attachmentURL(ctx.board, pin.id, n);
    det.append(h("a", { href: src, target: "_blank", rel: "noopener" }, h("img", { src, alt: a.name, loading: "lazy" })));
  } else if (a.type === "diff") {
    const pre = h("pre", { class: "diff" });
    for (const line of (a.content ?? "").split("\n")) {
      const c = line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : "";
      pre.append(h("span", { class: c }, line + "\n"));
    }
    det.append(pre);
  } else {
    det.append(h("pre", {}, a.content ?? ""));
  }
  return det;
}

const TEXT_PLACEHOLDER: Record<Pin["kind"], string> = {
  decision: "Your answer (Ctrl+Enter sends)",
  question: "Your answer (Ctrl+Enter sends)",
  leak: "Note (optional, Ctrl+Enter acknowledges)",
  status: "",
  approval: "Comment (optional)",
  task: "Note, or what you did instead (optional)",
  html: "",
};

/** The action Ctrl+Enter sends from a text box, where one is clear. */
const PRIMARY: Partial<Record<Pin["kind"], Action>> = { decision: "answer", question: "answer", leak: "acknowledge", task: "done" };

function inputs(pin: Pin, d: Draft | undefined, ctx: PinContext): Node[] {
  const out: Node[] = [];
  if ((pin.kind === "decision" || pin.kind === "question") && pin.options?.length) {
    const name = `opt-${pin.id}`;
    out.push(
      h(
        "div",
        { class: "options", role: "radiogroup" },
        ...pin.options.map((o) => {
          const input = h("input", { type: "radio", name, value: o.id, checked: d?.choice === o.id });
          // A second click on the picked option clears it.
          input.addEventListener("click", () => ctx.editDraft(pin, { choice: d?.choice === o.id ? undefined : o.id }));
          return h("label", { class: "option" }, input, h("span", {}, h("strong", {}, o.label), o.description ? h("small", {}, o.description) : null));
        }),
      ),
    );
  }
  if (pin.kind === "task" && pin.paste) {
    out.push(textBox(pin, ctx, "output", d?.output ?? "", "Paste the output here", OUTPUT_CAP));
    if (pin.warning) out.push(h("p", { class: "note warning" }, pin.warning));
  }
  if (pin.kind !== "status") out.push(textBox(pin, ctx, "text", d?.text ?? "", TEXT_PLACEHOLDER[pin.kind], TEXT_CAP));
  return out;
}

function textBox(pin: Pin, ctx: PinContext, field: "text" | "output", value: string, placeholder: string, cap: number): HTMLTextAreaElement {
  const ta = h("textarea", { rows: field === "output" ? "4" : "2", placeholder, "data-key": `${pin.id}:${field}`, maxlength: String(cap) });
  ta.value = value;
  ta.addEventListener("input", () => ctx.editDraft(pin, { [field]: ta.value }));
  ta.addEventListener("keydown", (e) => {
    const primary = PRIMARY[pin.kind];
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && primary) {
      e.preventDefault();
      if (!canSend(pin, primary, ctx.draft(pin))) ctx.send(pin, primary);
    }
  });
  return ta;
}

function frameEl(pin: Pin, ctx: PinContext): HTMLElement {
  // The draft typed here wins over the saved one: a forced render rebuilds the frame before the core catches up.
  return pinFrame(pin, { theme: ctx.theme, draft: ctx.draft(pin)?.value ?? null }, {
    save: (value) => ctx.editDraft(pin, { value }),
    submit: (value) => {
      ctx.editDraft(pin, { value });
      ctx.send(pin, "answer");
    },
  });
}

function actionsEl(pin: Pin, d: Draft | undefined, ctx: PinContext): HTMLElement {
  const row = h("div", { class: "actions" });
  for (const action of ACTIONS[pin.kind]) {
    // An html pin answers from inside its frame.
    if (pin.kind === "html" && action === "answer") continue;
    if (action === "rephrase") {
      row.append(h("button", { type: "button", class: "secondary", onclick: () => (toggle(ctx, pin, "rephrase"), ctx.rerender(pin)) }, ACTION_LABEL.rephrase));
      continue;
    }
    const why = canSend(pin, action, d);
    const label = pin.kind === "task" && action === "answer" ? "Reply instead" : ACTION_LABEL[action];
    const primary = action === PRIMARY[pin.kind] || action === "approve";
    row.append(
      h("button", { type: "button", class: primary ? "primary" : action === "dismiss" ? "secondary" : "", disabled: !!why, title: why ?? undefined, onclick: () => ctx.send(pin, action) }, label),
    );
  }
  if (!flag(ctx, pin, "rephrase")) return row;
  const note = h("input", { type: "text", placeholder: "What is unclear? (optional, Enter asks)", maxlength: String(TEXT_CAP), "data-key": `${pin.id}:rephrase` });
  const ask = () => {
    toggle(ctx, pin, "rephrase", false);
    ctx.send(pin, "rephrase", note.value);
  };
  note.addEventListener("keydown", (e) => {
    if (e.key === "Enter") ask();
    if (e.key === "Escape") (toggle(ctx, pin, "rephrase", false), ctx.rerender(pin));
  });
  queueMicrotask(() => note.focus());
  return h("div", {}, row, h("div", { class: "rephrase-box" }, note, h("button", { type: "button", onclick: ask }, "Ask for a rephrase")));
}

function queuedEl(pin: Pin, ctx: PinContext): HTMLElement {
  const a = pin.answer!;
  return h(
    "div",
    { class: "queued-line" },
    h("span", { class: "badge" }, "Queued"),
    h("span", { class: "what" }, queuedLine(pin, a)),
    isBehind(a, pin) ? h("span", { class: "note behind" }, `written against revision ${a.revision}, now ${pin.revision}`) : null,
    h("button", { type: "button", class: "small secondary", title: "Take the answer back and edit it", onclick: () => ctx.takeBack(pin) }, "Take back"),
  );
}
