// One pin on the board, compact: the summary with its age and icon actions on one line, the extras (links, detail,
// attachments, earlier wording) folded into a small row below, then options or a text field where the kind takes one
// (docs/contracts.md sections 2, 4 and 7).
import { attachmentURL } from "./api";
import { copyIcon, h, markdown } from "./dom";
import { pinFrame } from "./frame";
import { type Icon, icon } from "./icons";
import { ACTION_LABEL, ACTIONS, ago, BADGES, badgeOf, canSend, isBehind, isMulti, leadIn, OUTPUT_CAP, picked, QUEUED_LABEL, queuedLine, TEXT_CAP, tickDraft } from "./logic";
import type { Action, Attachment, Draft, Link, Pin, ThemeMode, Wording } from "./types";

/** What a pin needs from the board around it. */
export interface PinContext {
  board: string;
  theme: ThemeMode;
  draft(pin: Pin): Draft | undefined;
  editDraft(pin: Pin, change: Partial<Draft>): void;
  /** Saves a draft still waiting for its save at once. */
  saveDraft(pin: Pin): void;
  /** Sends `action` with the draft, or with `from` in its place (an option click, a queued answer replaced). */
  send(pin: Pin, action: Action, from?: Draft): void;
  takeBack(pin: Pin): void;
  /** Takes the queued answer back and puts `d` in its place as the draft (a tick on a queued pin). */
  redraft(pin: Pin, d: Draft): void;
  openLink(link: Link): boolean;
  openSession(agent: string): boolean;
  canOpenLink: boolean;
  canOpenSession: boolean;
  /** UI state kept across re-renders, by pin: `detail`, `earlier`, `att<n>`, `note`. */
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

const ICON: Record<Action, Icon> = {
  answer: "reply",
  acknowledge: "x",
  dismiss: "x",
  approve: "check",
  // Reject took the place of dismiss on approvals, so it gets the x where every other pin has dismiss.
  reject: "x",
  done: "check",
  rephrase: "rephrase",
};

/** Kinds whose text field always shows: there it is one of the answers. Other kinds open it with the note button. */
const FIELD_SHOWN = new Set<Pin["kind"]>(["decision", "question"]);
/** Kinds without a text field. */
const NO_FIELD = new Set<Pin["kind"]>(["status", "html"]);

/** The action Ctrl+Enter sends from a text field, where one is clear. */
const PRIMARY: Partial<Record<Pin["kind"], Action>> = { decision: "answer", question: "answer", leak: "acknowledge", task: "done", approval: "answer" };

const PLACEHOLDER: Partial<Record<Pin["kind"], string>> = {
  leak: "Reply (optional), goes with dismiss",
  approval: "Comment, goes with approve, reject or rephrase, or alone with reply",
  task: "Note, or what you did instead",
};

export function renderPin(pin: Pin, ctx: PinContext): HTMLElement {
  const d = ctx.draft(pin);
  const classes = ["pin", `kind-${pin.kind}`];
  if (pin.answer) classes.push("queued");
  if (pin.changed) classes.push("changed");
  const el = h("article", { class: classes.join(" "), id: `pin-${pin.id}`, "data-pin": pin.id });

  el.append(h("div", { class: "head" }, summaryEl(pin, d), actionsEl(pin, d, ctx)));
  const more = moreEl(pin, d, ctx);
  if (more) el.append(more);
  if (flag(ctx, pin, "detail") && pin.detail) el.append(h("div", { class: "panel" }, markdown(pin.detail)));
  if (flag(ctx, pin, "earlier") && pin.previous) el.append(h("div", { class: "panel earlier" }, ...wordingEls(pin.previous)));
  (pin.attachments ?? []).forEach((a, n) => {
    if (flag(ctx, pin, `att${n}`)) el.append(attachmentEl(pin, a, n, ctx));
  });
  if (pin.rephrase) {
    el.append(h("p", { class: "note rephrase-pending" }, "Rephrase asked", pin.rephrase.note ? `: “${pin.rephrase.note}”` : "", ". Waiting for the new wording."));
  }
  if (pin.kind === "task" && pin.command) {
    el.append(h("div", { class: "command" }, h("pre", {}, h("code", {}, pin.command)), copyIcon(() => pin.command ?? "", "Copy the command")));
  }
  if (pin.options?.length && (pin.kind === "decision" || pin.kind === "question")) el.append(optionsEl(pin, d, ctx));

  // A queued pin keeps the fields it had, read-only with what was sent, so its height doesn't change under the
  // pointer (the user, 2026-12-02). What is queued shows in the icon row.
  const queued = !!pin.answer;
  if (queued && pin.kind === "html") {
    const q = queuedEl(pin);
    if (q) el.append(q);
    return el;
  }
  const f = queued ? { text: pin.answer!.text, output: pin.answer!.output } : d;
  if (pin.kind === "html") el.append(frameEl(pin, ctx));
  if (pin.kind === "task" && pin.paste) {
    el.append(field(pin, ctx, "output", f?.output ?? "", pin.warning ? `Paste the output here · ${pin.warning}` : "Paste the output here", OUTPUT_CAP, queued));
    if (pin.warning && f?.output) el.append(h("p", { class: "note warning" }, pin.warning));
  }
  if (showField(pin, f as Draft | undefined, ctx)) {
    const placeholder = FIELD_SHOWN.has(pin.kind)
      ? isMulti(pin)
        ? "Other answer, sent with the ticked options"
        : pin.options?.length
          ? "Other answer"
          : "Your answer"
      : (PLACEHOLDER[pin.kind] ?? "");
    el.append(field(pin, ctx, "text", f?.text ?? "", placeholder, TEXT_CAP, queued));
  }
  return el;
}

function showField(pin: Pin, d: Draft | undefined, ctx: PinContext): boolean {
  if (NO_FIELD.has(pin.kind)) return false;
  return FIELD_SHOWN.has(pin.kind) || flag(ctx, pin, "note") || !!d?.text;
}

/** The summary with a bold lead-in where it has one, then its age; a slot for markers in front. */
function summaryEl(pin: Pin, d: Draft | undefined): HTMLElement {
  const lead = leadIn(pin.summary);
  return h(
    "p",
    { class: "summary" },
    markersEl(pin, d),
    ...(lead ? [h("strong", { class: "lead" }, lead[0]), " ", lead[1]] : [pin.summary]),
    " ",
    ageEl(pin.updatedAt),
  );
}

/** Small markers before the summary: the badge the agent set, reworded, behind. Empty when there is nothing to mark. */
function markersEl(pin: Pin, d: Draft | undefined): HTMLElement | null {
  const marks: HTMLElement[] = [];
  const badge = badgeOf(pin);
  if (badge) marks.push(h("span", { class: `marker badge-marker badge-${badge}`, title: BADGES[badge].title }, BADGES[badge].label));
  if (pin.changed) marks.push(h("span", { class: "marker changed-marker", title: `Reworded at revision ${pin.revision}` }, "reworded"));
  if (isBehind(d, pin) || isBehind(pin.answer, pin)) {
    const r = (pin.answer ?? d)!.revision;
    marks.push(h("span", { class: "marker behind-marker", title: `Written against revision ${r}; the pin is at ${pin.revision} now` }, `from r${r}`));
  }
  return marks.length ? h("span", { class: "markers" }, ...marks) : null;
}

export function ageEl(iso: string): HTMLElement {
  const t = new Date(iso);
  return h("time", { class: "age", datetime: iso, title: Number.isNaN(t.getTime()) ? iso : t.toLocaleString() }, ago(iso));
}

function iconButton(name: Icon, label: string, onclick: () => void, extra: { class?: string; disabled?: boolean; pressed?: boolean } = {}): HTMLButtonElement {
  return h(
    "button",
    {
      type: "button",
      class: `icon-btn ${extra.class ?? ""}`.trim(),
      title: label,
      "aria-label": label,
      "aria-pressed": extra.pressed === undefined ? undefined : String(extra.pressed),
      disabled: extra.disabled,
      onclick,
    },
    icon(name),
  );
}

/** The icon actions of a pin. Each carries the typed text with it. A queued pin has one: take back. */
function actionsEl(pin: Pin, d: Draft | undefined, ctx: PinContext): HTMLElement {
  const row = h("div", { class: "icons" });
  if (pin.answer) {
    const a = pin.answer;
    // An answer shows in its marked option and its field; other actions say what they were, kept short so the row
    // takes no more width than the buttons it replaces.
    if (a.action !== "answer") row.append(h("span", { class: "badge queued-tag", title: `Queued: ${queuedLine(pin, a)}` }, QUEUED_LABEL[a.action]));
    row.append(iconButton("undo", "Take the answer back", () => ctx.takeBack(pin), { class: "take-back" }));
    return row;
  }
  const text = !!d?.text?.trim();
  // A task and an approval have their own reply icon, which opens the field when it is empty, so a note icon beside it
  // would do the same (the user, 2026-12-02).
  if (!NO_FIELD.has(pin.kind) && !FIELD_SHOWN.has(pin.kind) && pin.kind !== "task" && pin.kind !== "approval") {
    const open = showField(pin, d, ctx);
    row.append(
      // A leak takes no answer of its own: its reply goes with the dismiss (the user, 2026-12-02).
      iconButton(
        "reply",
        open ? "Close the reply" : "Reply (goes with dismiss)",
        () => {
          if (open && text) return focusField(pin, "text");
          toggle(ctx, pin, "note", !open);
          ctx.rerender(pin);
          if (!open) focusField(pin, "text");
        },
        { class: "note-btn", pressed: open },
      ),
    );
  }
  for (const action of ACTIONS[pin.kind]) {
    // On a decision or question the check sends the typed text (an option click queues at once), or the ticked set on
    // a pin with `multiple`; on a free-form pin, the value its frame saved (the user, 2026-12-02).
    const why = canSend(pin, action, d);
    const over = why?.includes("over") || why?.startsWith("at most");
    let label =
      action !== "answer" ? ACTION_LABEL[action] : pin.kind === "task" ? "Reply instead (sends the note)" : pin.kind === "approval" ? "Reply (sends the comment alone)" : ACTION_LABEL[action];
    if (text && action !== "answer" && !NO_FIELD.has(pin.kind)) label += action === "rephrase" ? ", with the text as what is unclear" : ", with the text";
    if (why) label += ` (${why})`;
    // Ctrl+Enter in the field is a shortcut for this icon, never the only way (the user, 2026-12-02).
    else if (action === PRIMARY[pin.kind] && !NO_FIELD.has(pin.kind)) label += " · Ctrl+Enter";
    row.append(
      iconButton(
        action === "answer" && (pin.kind === "decision" || pin.kind === "question" || pin.kind === "html") ? "check" : ICON[action],
        label,
        () => {
          // A missing text opens the field instead of failing; nothing ticked or typed on a pin with `multiple`
          // goes to its field too.
          // Checked again at the click: a free-form pin saves its value without a redraw.
          const now = canSend(pin, action, ctx.draft(pin));
          if (now && pin.kind === "html") return;
          if (now) return void (toggle(ctx, pin, "note", true), ctx.rerender(pin), focusField(pin, "text"));
          ctx.send(pin, action);
        },
        // A free-form pin has no field to open: its check waits for the frame to save a value.
        { class: `act-${action}`, disabled: over || (!!why && pin.kind === "html") },
      ),
    );
  }
  return row;
}

function focusField(pin: Pin, f: "text" | "output"): void {
  document.querySelector<HTMLElement>(`[data-key="${CSS.escape(`${pin.id}:${f}`)}"]`)?.focus();
}

/** One small row of folded extras: where a relayed question came from, links, and toggles for what is folded. */
function moreEl(pin: Pin, d: Draft | undefined, ctx: PinContext): HTMLElement | null {
  const items: Node[] = [];
  if (pin.kind === "question" && pin.source) items.push(sourceEl(pin.source, ctx));
  for (const l of pin.links ?? []) items.push(linkEl(l, ctx));
  if (pin.detail) items.push(chip(pin, ctx, "detail", "details"));
  if (pin.previous && (pin.changed || isBehind(d, pin) || isBehind(pin.answer, pin))) items.push(chip(pin, ctx, "earlier", `earlier wording (r${pin.previous.revision})`));
  (pin.attachments ?? []).forEach((a, n) => items.push(chip(pin, ctx, `att${n}`, a.name)));
  return items.length ? h("div", { class: "more" }, ...items) : null;
}

function chip(pin: Pin, ctx: PinContext, f: string, label: string): HTMLButtonElement {
  const open = flag(ctx, pin, f);
  return h("button", { type: "button", class: "chip", "aria-expanded": String(open), onclick: () => (toggle(ctx, pin, f), ctx.rerender(pin)) }, label);
}

function sourceEl(src: NonNullable<Pin["source"]>, ctx: PinContext): HTMLElement {
  const who = src.name || src.agent.slice(0, 8);
  return h(
    "span",
    { class: "source" },
    "via ",
    ctx.canOpenSession
      ? h("button", { class: "link", type: "button", title: `Open the session of ${src.agent}`, onclick: () => ctx.openSession(src.agent) }, who)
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
  return h("span", { class: "pin-link plain", title: `${l.kind}: ${l.target}` }, label, copyIcon(() => l.target, `Copy ${l.target}`));
}

function wordingEls(w: Wording): Node[] {
  const out: Node[] = [];
  if (w.summary) out.push(h("p", { class: "summary old" }, w.summary));
  if (w.detail) out.push(markdown(w.detail));
  if (w.options?.length) out.push(h("ul", {}, ...w.options.map((o) => h("li", {}, o.label, o.description ? ` · ${o.description}` : ""))));
  if (w.command) out.push(h("pre", {}, h("code", {}, w.command)));
  return out;
}

function attachmentEl(pin: Pin, a: Attachment, n: number, ctx: PinContext): HTMLElement {
  const box = h("div", { class: `panel attachment att-${a.type}` });
  if (a.type === "image") {
    const src = attachmentURL(ctx.board, pin.id, n);
    box.append(h("a", { href: src, target: "_blank", rel: "noopener" }, h("img", { src, alt: a.name, loading: "lazy" })));
  } else if (a.type === "diff") {
    const pre = h("pre", { class: "diff" });
    for (const line of (a.content ?? "").split("\n")) {
      const c = line.startsWith("+") && !line.startsWith("+++") ? "add" : line.startsWith("-") && !line.startsWith("---") ? "del" : line.startsWith("@@") ? "hunk" : "";
      pre.append(h("span", { class: c }, line + "\n"));
    }
    box.append(pre);
  } else {
    box.append(h("pre", {}, a.content ?? ""));
  }
  return box;
}

/**
 * The options of a decision or question. A click is the whole answer: it queues at once, with any typed text. A
 * click on the queued option takes it back; on another one, replaces the queued answer. On a pin with `multiple` the
 * options are checkboxes, and ticks make a draft that the check icon sends.
 */
function optionsEl(pin: Pin, d: Draft | undefined, ctx: PinContext): HTMLElement {
  if (isMulti(pin)) return checkboxesEl(pin, d, ctx);
  const queued = picked(pin.answer);
  const drafted = picked(d);
  return h(
    "div",
    { class: "options", role: "group", "aria-label": "Options" },
    ...(pin.options ?? []).map((o) => {
      const isQueued = queued.includes(o.id);
      const isDrafted = !pin.answer && drafted.includes(o.id);
      const title = isQueued ? "Queued; click to take it back" : pin.answer ? "Answer this instead" : d?.text?.trim() ? "Answer with this option and the text below" : "Answer with this option";
      return h(
        "button",
        {
          type: "button",
          class: `option${isQueued ? " queued" : ""}${isDrafted ? " picked" : ""}`,
          "aria-pressed": String(isQueued),
          title,
          onclick: () => {
            if (isQueued) return ctx.takeBack(pin);
            const base: Draft = pin.answer ? { ...pin.answer, revision: pin.revision } : { ...(d ?? {}), revision: d?.revision ?? pin.revision };
            ctx.send(pin, "answer", { ...base, choice: o.id });
          },
        },
        isQueued ? icon("check") : null,
        h("span", { class: "label" }, o.label),
        o.description ? h("span", { class: "desc" }, o.description) : null,
      );
    }),
  );
}

/**
 * The options of a pin with `multiple`, as checkboxes. A tick saves the ticked set as the draft and queues nothing;
 * the check icon or Ctrl+Enter in the field sends it. A tick on a queued pin takes the answer back and
 * makes the changed set the draft. Past `maxChoices` an unticked option is disabled.
 */
function checkboxesEl(pin: Pin, d: Draft | undefined, ctx: PinContext): HTMLElement {
  const ticked = picked(d);
  const full = !!pin.maxChoices && ticked.length >= pin.maxChoices;
  const hint = `${pin.maxChoices ? `tick up to ${pin.maxChoices}` : "tick any"}, then send with the check`;
  return h(
    "div",
    { class: "options multi", role: "group", "aria-label": `Options, ${hint}` },
    ...(pin.options ?? []).map((o) => {
      const on = ticked.includes(o.id);
      const blocked = full && !on;
      const title = blocked ? `At most ${pin.maxChoices} options` : on ? (pin.answer ? "Queued; untick to change the answer" : "Untick") : "Tick";
      return h(
        "button",
        {
          type: "button",
          role: "checkbox",
          class: `option${on ? (pin.answer ? " queued" : " picked") : ""}`,
          "aria-checked": String(on),
          title,
          disabled: blocked,
          onclick: () => {
            const next = tickDraft(pin, d, o.id);
            if (!next) return;
            if (pin.answer) return ctx.redraft(pin, next);
            ctx.editDraft(pin, { choices: next.choices });
          },
        },
        h("span", { class: "box" }, on ? icon("check") : null),
        h("span", { class: "label" }, o.label),
        o.description ? h("span", { class: "desc" }, o.description) : null,
      );
    }),
    h("span", { class: "options-hint" }, hint),
  );
}

/** A text field of one line that grows with its text. */
function field(pin: Pin, ctx: PinContext, f: "text" | "output", value: string, placeholder: string, cap: number, readOnly = false): HTMLTextAreaElement {
  const ta = h("textarea", { class: `grow field-${f}`, rows: "1", placeholder, "aria-label": placeholder, "data-key": `${pin.id}:${f}`, maxlength: String(cap) });
  ta.value = value;
  // What a queued answer sent: shown, not edited. Take the answer back to change it.
  if (readOnly) return (ta.readOnly = true), ta;
  ta.addEventListener("input", () => ctx.editDraft(pin, { [f]: ta.value }));
  ta.addEventListener("keydown", (e) => {
    const primary = PRIMARY[pin.kind];
    // The same keys in every field: Shift+Enter a new line, Enter saves and leaves the field, Ctrl+Enter sends.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        if (primary && !canSend(pin, primary, ctx.draft(pin))) ctx.send(pin, primary);
      } else {
        ctx.saveDraft(pin);
        ta.blur();
      }
    }
    if (e.key === "Escape" && f === "text" && !ta.value && flag(ctx, pin, "note")) {
      toggle(ctx, pin, "note", false);
      ctx.rerender(pin);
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

/** What is queued, in one line; none for an option alone, which its mark shows. */
function queuedEl(pin: Pin): HTMLElement | null {
  const a = pin.answer!;
  const shown = (id: string) => !!pin.options?.some((o) => o.id === id);
  const ids = picked(a);
  const withOption = !(ids.length && ids.every(shown));
  if (!withOption && !a.text) return null;
  return h("p", { class: "queued-line" }, h("span", { class: "badge" }, "Queued"), " ", queuedLine(pin, a, withOption));
}
