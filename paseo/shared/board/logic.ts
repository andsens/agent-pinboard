// Generated from web/src by `npm run sync` (scripts/sync-board.mjs). Edit web/src, not this copy.
// The rules of the board that need no DOM: what each kind lets the user do, what counts as queued or behind, and the
// labels a board shows. Shared by the view (web/) and the native board of the Paseo plugin. docs/contracts.md
// sections 2 and 4.
import type { Action, Answer, Badge, Board, Draft, Kind, Pin } from "./types";

/** The actions each kind takes (section 2), in the order the view shows their buttons. */
export const ACTIONS: Record<Kind, Action[]> = {
  decision: ["answer", "rephrase", "dismiss"],
  question: ["answer", "rephrase", "dismiss"],
  critical: ["acknowledge"],
  status: ["dismiss"],
  // Reject sits where dismiss sits on the other kinds, at the right end (the user, 2026-12-02).
  approval: ["approve", "answer", "rephrase", "reject"],
  task: ["done", "answer", "rephrase", "dismiss"],
  html: ["answer", "rephrase", "dismiss"],
};

/** The tooltip and accessible name of each action button. A critical pin is acknowledged with the dismiss button. */
export const ACTION_LABEL: Record<Action, string> = {
  answer: "Send",
  acknowledge: "Dismiss",
  dismiss: "Dismiss",
  approve: "Approve",
  reject: "Reject",
  done: "Done",
  rephrase: "Ask for a rephrase",
};

/** The three regions of a board: critical pins up top, status at the bottom, the rest in the middle. */
export type Section = "important" | "main" | "status";

export function sectionOf(kind: Kind): Section {
  return kind === "critical" ? "important" : kind === "status" ? "status" : "main";
}

/**
 * The pins of each section in the order the view shows them: board order, apart from status, which goes newest
 * update first so older ones scroll out of view.
 */
export function sections(pins: readonly Pin[]): Record<Section, Pin[]> {
  const out: Record<Section, Pin[]> = { important: [], main: [], status: [] };
  for (const p of pins) out[sectionOf(p.kind)].push(p);
  out.status.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return out;
}

/** The options a draft or answer picks: `choices` on a pin with `multiple`, else the one `choice`. */
export function picked(entry: { choice?: string; choices?: string[] } | undefined): string[] {
  if (entry?.choices?.length) return entry.choices;
  return entry?.choice ? [entry.choice] : [];
}

/** Whether a pin lets the user pick several options (set by the agent, the user 2026-12-01). */
export function isMulti(pin: Pin): boolean {
  return !!pin.multiple && (pin.kind === "decision" || pin.kind === "question");
}

/**
 * The picks of a multiple-choice draft after a click on option `id`: on or off, in option order. Null when the pick
 * would go past `maxChoices`.
 */
export function togglePick(pin: Pin, d: Draft | undefined, id: string): string[] | null {
  const now = new Set(picked(d));
  if (now.has(id)) now.delete(id);
  else if (pin.maxChoices && now.size >= pin.maxChoices) return null;
  else now.add(id);
  return (pin.options ?? []).map((o) => o.id).filter((o) => now.has(o));
}

/**
 * The draft a pin with `multiple` shows while its answer is queued: the queued picks and text, so the ticks of the
 * queued set stay marked. Other pins show their saved draft.
 */
export function shownDraft(pin: Pin): Draft | undefined {
  if (!isMulti(pin) || !pin.answer) return pin.draft;
  const d: Draft = { revision: pin.answer.revision };
  if (pin.answer.choices?.length) d.choices = pin.answer.choices;
  if (pin.answer.text) d.text = pin.answer.text;
  return d;
}

/**
 * The draft after a tick on option `id` of a pin with `multiple`: the draft with the new picks, without `choices`
 * once nothing is ticked. A tick queues nothing; the check icon or Enter sends the set. Undefined past `maxChoices`.
 */
export function tickDraft(pin: Pin, d: Draft | undefined, id: string): Draft | undefined {
  const next = togglePick(pin, d, id);
  if (!next) return undefined;
  const out: Draft = { ...(d ?? {}), revision: d?.revision ?? pin.revision };
  if (next.length) out.choices = next;
  else delete out.choices;
  return out;
}

/** The badges an agent sets on a decision or question, with their label and tooltip. */
export const BADGES: Record<Badge, { label: string; title: string }> = {
  blocker: { label: "blocker", title: "Blocker: the agent can't go on without this" },
  default: { label: "default", title: "Going with a default: the agent goes ahead as stated; answer to override" },
  later: { label: "later", title: "Needed later, before the point the agent names" },
};

export function badgeOf(pin: Pin): Badge | null {
  return (pin.kind === "decision" || pin.kind === "question") && pin.badge && pin.badge in BADGES ? pin.badge : null;
}

/** A bold lead-in: the text before a colon near the start of a summary, as in a terse chat list. */
export function leadIn(summary: string): [string, string] | null {
  const m = /^([^:\n]{2,48}):\s+(\S[\s\S]*)$/.exec(summary);
  return m ? [m[1]! + ":", m[2]!] : null;
}

/** How long ago `iso` was, in the shortest form: now, 5m, 3h, 2d, or the date. */
export function ago(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.max(0, (now - t) / 1000);
  if (s < 45) return "now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
}

/** What a queued action is called in the queued line of a pin. */
export const QUEUED_LABEL: Record<Action, string> = {
  answer: "Answer",
  acknowledge: "Dismissed",
  dismiss: "Dismissed",
  approve: "Approved",
  reject: "Rejected",
  done: "Done",
  rephrase: "Rephrase asked",
};

/** Caps on what the user sends (section 2). */
export const TEXT_CAP = 4000;
export const OUTPUT_CAP = 16000;
export const VALUE_CAP = 16 * 1024;

export function allows(kind: Kind, action: Action): boolean {
  return ACTIONS[kind].includes(action);
}

/** A draft or answer written against an earlier revision of the pin (section 4). */
export function isBehind(entry: Draft | undefined, pin: Pin): boolean {
  return !!entry && entry.revision < pin.revision;
}

export function queuedCount(board: Board): number {
  return board.pins.filter((p) => p.answer).length;
}

/** Pins that still wait on the user: no answer queued, and not a status, which asks nothing. */
export function waitingCount(board: Board): number {
  return board.pins.filter((p) => !p.answer && p.kind !== "status").length;
}

export function draftEmpty(d: Draft | undefined): boolean {
  if (!d) return true;
  return !d.choice && !d.choices?.length && !d.text?.trim() && !d.output?.trim() && (d.value === undefined || d.value === null);
}

/**
 * Whether `action` can be sent with what is in the draft now; the reason when not. A decision or question answer
 * needs an option or text, a task answer (without done) needs text, a rephrase takes an empty note.
 */
export function canSend(pin: Pin, action: Action, d: Draft | undefined): string | null {
  if (!allows(pin.kind, action)) return `a ${pin.kind} pin takes no ${action}`;
  if ((d?.text?.length ?? 0) > TEXT_CAP) return `text is over ${TEXT_CAP} characters`;
  if ((d?.output?.length ?? 0) > OUTPUT_CAP) return `output is over ${OUTPUT_CAP} characters`;
  if (action !== "answer") return null;
  if (pin.kind === "html") return d?.value === undefined ? "nothing picked yet" : null;
  if (pin.kind === "task") return d?.text?.trim() ? null : "type what you did instead";
  if (pin.kind === "approval") return d?.text?.trim() ? null : "type a comment";
  if (isMulti(pin) && pin.maxChoices && picked(d).length > pin.maxChoices) return `at most ${pin.maxChoices} options`;
  return picked(d).length || d?.text?.trim() ? null : isMulti(pin) ? "tick options or type an answer" : "pick an option or type an answer";
}

/**
 * The answer to send for `action` from the draft: only the fields the action takes, against the revision the draft
 * was written against (or the pin revision without a draft). Every action carries the typed text; a rephrase carries
 * it as its note.
 */
export function answerFrom(pin: Pin, action: Action, d: Draft | undefined): Answer {
  const revision = d?.revision ?? pin.revision;
  const a: Answer = { revision, action };
  const text = d?.text?.trim();
  if (text) a.text = text;
  if (action === "answer" && isMulti(pin)) {
    const choices = picked(d).filter((id) => pin.options?.some((o) => o.id === id));
    if (choices.length) a.choices = choices;
  } else if (action === "answer" && d?.choice && pin.options?.some((o) => o.id === d.choice)) a.choice = d.choice;
  if (action === "done" && d?.output?.trim()) a.output = d.output;
  if (action === "answer" && pin.kind === "html" && d?.value !== undefined) a.value = d.value;
  return a;
}

/**
 * One line on what is queued for a pin, for the queued state. `withOption` false leaves out the option, for a pin
 * that shows its options marked.
 */
export function queuedLine(pin: Pin, a: Answer, withOption = true): string {
  const parts: string[] = [QUEUED_LABEL[a.action]];
  if (withOption) {
    // Without it the marked options say it.
    const label = (id: string) => (pin.options?.find((o) => o.id === id) ?? pin.previous?.options?.find((o) => o.id === id))?.label;
    if (a.choice) parts.push(label(a.choice) ?? a.label ?? a.choice);
    for (const id of a.choices ?? []) parts.push(label(id) ?? id);
  }
  if (a.value !== undefined) parts.push(short(JSON.stringify(a.value), 80));
  if (a.text) parts.push(short(a.text, 120));
  if (a.output) parts.push(`output (${a.output.split("\n").length} lines)`);
  return parts.join(" · ");
}

export function short(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

/** Who the board belongs to, for the board list and the header. */
export function boardTitle(b: { id: string; name?: string }): string {
  return b.name || b.id;
}
