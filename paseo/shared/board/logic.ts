// Generated from shared/board of the repo root by `npm run sync` (scripts/sync-board.mjs). Edit that, not this copy.
import type { Action, Answer, Badge, Board, Draft, Kind, Pin } from "./types";

/** In the order the board shows their buttons. */
export const ACTIONS: Record<Kind, Action[]> = {
  decision: ["answer", "rephrase", "dismiss"],
  question: ["answer", "rephrase", "dismiss"],
  critical: ["acknowledge"],
  status: ["dismiss"],
  approval: ["approve", "answer", "rephrase", "reject"],
  task: ["done", "answer", "rephrase", "dismiss"],
};

export const ACTION_LABEL: Record<Action, string> = {
  answer: "Send",
  acknowledge: "Dismiss",
  dismiss: "Dismiss",
  approve: "Approve",
  reject: "Reject",
  done: "Done",
  rephrase: "Ask for a rephrase",
};

export type Section = "important" | "main" | "status";

export function sectionOf(kind: Kind): Section {
  return kind === "critical" ? "important" : kind === "status" ? "status" : "main";
}

export function sections(pins: readonly Pin[]): Record<Section, Pin[]> {
  const out: Record<Section, Pin[]> = { important: [], main: [], status: [] };
  for (const p of pins) out[sectionOf(p.kind)].push(p);
  out.status.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  return out;
}

export function picked(entry: { choice?: string; choices?: string[] } | undefined): string[] {
  if (entry?.choices?.length) return entry.choices;
  return entry?.choice ? [entry.choice] : [];
}

export function isMulti(pin: Pin): boolean {
  return !!pin.multiple && (pin.kind === "decision" || pin.kind === "question");
}

export function togglePick(pin: Pin, d: Draft | undefined, id: string): string[] | null {
  const now = new Set(picked(d));
  if (now.has(id)) now.delete(id);
  else if (pin.maxChoices && now.size >= pin.maxChoices) return null;
  else now.add(id);
  return (pin.options ?? []).map((o) => o.id).filter((o) => now.has(o));
}

export function shownDraft(pin: Pin): Draft | undefined {
  if (!isMulti(pin) || !pin.answer) return pin.draft;
  const d: Draft = { revision: pin.answer.revision };
  if (pin.answer.choices?.length) d.choices = pin.answer.choices;
  if (pin.answer.text) d.text = pin.answer.text;
  return d;
}

export function tickDraft(pin: Pin, d: Draft | undefined, id: string): Draft | undefined {
  const next = togglePick(pin, d, id);
  if (!next) return undefined;
  const out: Draft = { ...(d ?? {}), revision: pin.revision };
  if (next.length) out.choices = next;
  else delete out.choices;
  return out;
}

export const BADGES: Record<Badge, { label: string; title: string }> = {
  blocker: { label: "blocker", title: "Blocker: the agent can't go on without this" },
  default: { label: "default", title: "Going with a default: the agent goes ahead as stated; answer to override" },
  later: { label: "later", title: "Needed later, before the point the agent names" },
};

export function badgeOf(pin: Pin): Badge | null {
  return (pin.kind === "decision" || pin.kind === "question") && pin.badge && pin.badge in BADGES ? pin.badge : null;
}

export function leadIn(summary: string): [string, string] | null {
  const m = /^([^:\n]{2,48}):\s+(\S[\s\S]*)$/.exec(summary);
  return m ? [m[1]! + ":", m[2]!] : null;
}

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

export const QUEUED_LABEL: Record<Action, string> = {
  answer: "Answer",
  acknowledge: "Dismissed",
  dismiss: "Dismissed",
  approve: "Approved",
  reject: "Rejected",
  done: "Done",
  rephrase: "Rephrase asked",
};

export const TEXT_CAP = 4000;
export const OUTPUT_CAP = 16000;

/** A board file can hold a kind outside `Kind`, from a newer version. */
export function actionsOf(kind: Kind): Action[] {
  return (ACTIONS as Partial<Record<string, Action[]>>)[kind] ?? [];
}

export function allows(kind: Kind, action: Action): boolean {
  return actionsOf(kind).includes(action);
}

export function isBehind(entry: Draft | undefined, pin: Pin): boolean {
  return !!entry && entry.revision < pin.revision;
}

export function queuedCount(board: Board): number {
  return board.pins.filter((p) => p.answer).length;
}

export function waitingCount(board: Board): number {
  return board.pins.filter((p) => !p.answer && p.kind !== "status").length;
}

export function draftEmpty(d: Draft | undefined): boolean {
  if (!d) return true;
  return !d.choice && !d.choices?.length && !d.text?.trim() && !d.output?.trim();
}

export function canSend(pin: Pin, action: Action, d: Draft | undefined): string | null {
  if (!allows(pin.kind, action)) return `a ${pin.kind} pin takes no ${action}`;
  if ((d?.text?.length ?? 0) > TEXT_CAP) return `text is over ${TEXT_CAP} characters`;
  if ((d?.output?.length ?? 0) > OUTPUT_CAP) return `output is over ${OUTPUT_CAP} characters`;
  if (action !== "answer") return null;
  if (pin.kind === "task") return d?.text?.trim() ? null : "type what you did instead";
  if (pin.kind === "approval") return d?.text?.trim() ? null : "type a comment";
  if (isMulti(pin) && pin.maxChoices && picked(d).length > pin.maxChoices) return `at most ${pin.maxChoices} options`;
  return picked(d).length || d?.text?.trim() ? null : isMulti(pin) ? "tick options or type an answer" : "pick an option or type an answer";
}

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
  return a;
}

export function queuedLine(pin: Pin, a: Answer, withOption = true): string {
  const parts: string[] = [QUEUED_LABEL[a.action]];
  if (withOption) {
    const label = (id: string) => (pin.options?.find((o) => o.id === id) ?? pin.previous?.options?.find((o) => o.id === id))?.label;
    if (a.choice) parts.push(label(a.choice) ?? a.choice);
    for (const id of a.choices ?? []) parts.push(label(id) ?? id);
  }
  if (a.text) parts.push(short(a.text, 120));
  if (a.output) parts.push(`output (${a.output.split("\n").length} lines)`);
  return parts.join(" · ");
}

export function short(s: string, n: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

export function boardTitle(b: { id: string; name?: string }): string {
  return b.name || b.id;
}
