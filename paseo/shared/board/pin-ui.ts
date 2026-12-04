// Generated from shared/board of the repo root by `npm run sync` (scripts/sync-board.mjs). Edit that, not this copy.
import { ACTION_LABEL, actionsOf, canSend, isMulti, QUEUED_LABEL, queuedLine } from "./logic";
import type { Action, Draft, Kind, Pin } from "./types";

export type ActionIcon = "check" | "x" | "reply" | "rephrase" | "undo";

const ICON: Record<Action, ActionIcon> = {
  answer: "reply",
  acknowledge: "x",
  dismiss: "x",
  approve: "check",
  reject: "x",
  done: "check",
  rephrase: "rephrase",
};

export const FIELD_SHOWN: ReadonlySet<Kind> = new Set<Kind>(["decision", "question"]);
export const NO_FIELD: ReadonlySet<Kind> = new Set<Kind>(["status"]);

/** What Enter sends from the text field. */
export const PRIMARY: Partial<Record<Kind, Action>> = {
  decision: "answer",
  question: "answer",
  critical: "acknowledge",
  task: "done",
  approval: "answer",
};

const PLACEHOLDER: Partial<Record<Kind, string>> = {
  critical: "Reply (optional), goes with dismiss",
  approval: "Comment, goes with approve, reject or rephrase, or alone with reply",
  task: "Note, or what you did instead",
};

export function showField(pin: Pin, d: Draft | undefined, noteOpen: boolean): boolean {
  if (NO_FIELD.has(pin.kind)) return false;
  return FIELD_SHOWN.has(pin.kind) || noteOpen || !!d?.text;
}

/** Also the accessible name of the field. */
export function fieldPlaceholder(pin: Pin): string {
  if (!FIELD_SHOWN.has(pin.kind)) return PLACEHOLDER[pin.kind] ?? "";
  if (isMulti(pin)) return "Other answer, sent with the ticked options";
  return pin.options?.length ? "Other answer" : "Your answer";
}

export function outputPlaceholder(pin: Pin): string {
  return pin.warning ? `Paste the output here · ${pin.warning}` : "Paste the output here";
}

export function unknownKind(pin: Pin): string | null {
  return actionsOf(pin.kind).length ? null : `A "${pin.kind}" pin. This version of the board doesn't know the kind and can't answer it.`;
}

export type IconEntry =
  | { kind: "queued"; label: string; title: string }
  | { kind: "take-back"; icon: "undo"; label: string }
  | { kind: "note"; icon: "reply"; label: string; pressed: boolean }
  /** `disabled` only for a text over its cap; with any other `why` a press opens the field (`pressAction`). */
  | { kind: "action"; action: Action; icon: ActionIcon; label: string; disabled: boolean; why: string | null };

export function iconRow(pin: Pin, d: Draft | undefined, noteOpen: boolean, shortcut = " · Enter"): IconEntry[] {
  const row: IconEntry[] = [];
  if (pin.answer) {
    const a = pin.answer;
    if (a.action !== "answer") row.push({ kind: "queued", label: QUEUED_LABEL[a.action], title: `Queued: ${queuedLine(pin, a)}` });
    row.push({ kind: "take-back", icon: "undo", label: "Take the answer back" });
    return row;
  }
  const text = !!d?.text?.trim();
  if (pin.kind === "critical") {
    const open = showField(pin, d, noteOpen);
    row.push({ kind: "note", icon: "reply", label: open ? "Close the reply" : "Reply (goes with dismiss)", pressed: open });
  }
  for (const action of actionsOf(pin.kind)) {
    const why = canSend(pin, action, d);
    const over = !!why && (why.includes("over") || why.startsWith("at most"));
    let label =
      action !== "answer"
        ? ACTION_LABEL[action]
        : pin.kind === "task"
          ? "Reply instead (sends the note)"
          : pin.kind === "approval"
            ? "Reply (sends the comment alone)"
            : ACTION_LABEL[action];
    if (text && action !== "answer" && !NO_FIELD.has(pin.kind)) label += action === "rephrase" ? ", with the text as what is unclear" : ", with the text";
    if (why) label += ` (${why})`;
    else if (action === PRIMARY[pin.kind] && !NO_FIELD.has(pin.kind)) label += shortcut;
    const icon = action === "answer" && (pin.kind === "decision" || pin.kind === "question") ? "check" : ICON[action];
    row.push({ kind: "action", action, icon, label, disabled: over, why });
  }
  return row;
}

export function pressAction(pin: Pin, action: Action, d: Draft | undefined): "send" | "open-field" {
  return canSend(pin, action, d) ? "open-field" : "send";
}

/** The title of a single-choice option button. */
export function optionTitle(pin: Pin, d: Draft | undefined, queued: boolean): string {
  if (queued) return "Queued; click to take it back";
  if (pin.answer) return "Answer this instead";
  return d?.text?.trim() ? "Answer with this option and the text below" : "Answer with this option";
}

export function multiHint(pin: Pin): string {
  return `${pin.maxChoices ? `tick up to ${pin.maxChoices}` : "tick any"}, then send with the check`;
}
