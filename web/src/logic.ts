// The rules of the board that need no DOM: what each kind lets the user do, what counts as queued or behind, and the
// labels the view shows. docs/contracts.md sections 2 and 4.
import type { Action, Answer, Board, Draft, Kind, Pin } from "./types";

/** The actions each kind takes (section 2), in the order the view shows their buttons. */
export const ACTIONS: Record<Kind, Action[]> = {
  decision: ["answer", "rephrase", "dismiss"],
  question: ["answer", "rephrase", "dismiss"],
  leak: ["acknowledge"],
  status: ["dismiss"],
  approval: ["approve", "reject", "rephrase", "dismiss"],
  task: ["done", "answer", "rephrase", "dismiss"],
  html: ["answer", "rephrase", "dismiss"],
};

export const KIND_LABEL: Record<Kind, string> = {
  decision: "Decision",
  question: "Question",
  leak: "Leak",
  status: "Status",
  approval: "Approval",
  task: "Task for you",
  html: "Pin",
};

export const ACTION_LABEL: Record<Action, string> = {
  answer: "Send",
  acknowledge: "Acknowledge",
  dismiss: "Dismiss",
  approve: "Approve",
  reject: "Reject",
  done: "Done",
  rephrase: "Rephrase…",
};

/** What a queued action is called in the queued line of a pin. */
export const QUEUED_LABEL: Record<Action, string> = {
  answer: "Answer",
  acknowledge: "Acknowledged",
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

/** Pins that still wait on the user: no answer queued. */
export function waitingCount(board: Board): number {
  return board.pins.filter((p) => !p.answer).length;
}

export function draftEmpty(d: Draft | undefined): boolean {
  if (!d) return true;
  return !d.choice && !d.text?.trim() && !d.output?.trim() && (d.value === undefined || d.value === null);
}

/**
 * Whether `action` can be sent with what is in the draft now; the reason when not. A decision or question answer
 * needs an option or text, a task answer (without done) needs text, a rephrase takes an empty note.
 */
export function canSend(pin: Pin, action: Action, d: Draft | undefined): string | null {
  if (!allows(pin.kind, action)) return `a ${pin.kind} takes no ${action}`;
  if ((d?.text?.length ?? 0) > TEXT_CAP) return `text is over ${TEXT_CAP} characters`;
  if ((d?.output?.length ?? 0) > OUTPUT_CAP) return `output is over ${OUTPUT_CAP} characters`;
  if (action !== "answer") return null;
  if (pin.kind === "html") return d?.value === undefined ? "nothing picked yet" : null;
  if (pin.kind === "task") return d?.text?.trim() ? null : "type what you did instead";
  return d?.choice || d?.text?.trim() ? null : "pick an option or type an answer";
}

/**
 * The answer to send for `action` from the draft: only the fields the action takes, against the revision the draft
 * was written against (or the pin revision without a draft). A rephrase carries its note as `text`.
 */
export function answerFrom(pin: Pin, action: Action, d: Draft | undefined, note?: string): Answer {
  const revision = d?.revision ?? pin.revision;
  if (action === "rephrase") return { revision, action, ...(note?.trim() ? { text: note.trim() } : {}) };
  if (action === "dismiss") return { revision, action };
  const a: Answer = { revision, action };
  const text = d?.text?.trim();
  if (text) a.text = text;
  if (action === "answer" && d?.choice && pin.options?.some((o) => o.id === d.choice)) a.choice = d.choice;
  if (action === "done" && d?.output?.trim()) a.output = d.output;
  if (action === "answer" && pin.kind === "html" && d?.value !== undefined) a.value = d.value;
  return a;
}

/** One line on what is queued for a pin, for the queued state. */
export function queuedLine(pin: Pin, a: Answer): string {
  const parts: string[] = [QUEUED_LABEL[a.action]];
  const opt = a.choice ? (pin.options ?? pin.previous?.options)?.find((o) => o.id === a.choice) : undefined;
  if (opt) parts.push(opt.label);
  else if (a.label) parts.push(a.label);
  else if (a.choice) parts.push(a.choice);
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
