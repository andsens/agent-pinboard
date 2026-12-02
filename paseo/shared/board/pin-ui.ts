// Generated from web/src by `npm run sync` (scripts/sync-board.mjs). Edit web/src, not this copy.
// What a pin shows and offers, without drawing it: which text field it has, its placeholder, and the icon actions
// in their order with their labels (docs/contracts.md section 7). Shared by the view (web/) and the native board of
// the Paseo plugin, which each draw it their own way.
import { ACTION_LABEL, ACTIONS, canSend, isMulti, QUEUED_LABEL, queuedLine } from "./logic";
import type { Action, Draft, Kind, Pin } from "./types";

/** The icons of the pin actions. Each surface maps them to its own glyphs. */
export type ActionIcon = "check" | "x" | "reply" | "rephrase" | "undo";

const ICON: Record<Action, ActionIcon> = {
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
export const FIELD_SHOWN: ReadonlySet<Kind> = new Set<Kind>(["decision", "question"]);
/** Kinds without a text field. */
export const NO_FIELD: ReadonlySet<Kind> = new Set<Kind>(["status", "html"]);

/** The action Enter sends from a text field, where one is clear. */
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

/** Whether the text field of a pin shows: always on a decision or question, else once opened or holding text. */
export function showField(pin: Pin, d: Draft | undefined, noteOpen: boolean): boolean {
  if (NO_FIELD.has(pin.kind)) return false;
  return FIELD_SHOWN.has(pin.kind) || noteOpen || !!d?.text;
}

/** The placeholder, and accessible name, of the text field of a pin. */
export function fieldPlaceholder(pin: Pin): string {
  if (!FIELD_SHOWN.has(pin.kind)) return PLACEHOLDER[pin.kind] ?? "";
  if (isMulti(pin)) return "Other answer, sent with the ticked options";
  return pin.options?.length ? "Other answer" : "Your answer";
}

/** The placeholder of the paste box of a task. */
export function outputPlaceholder(pin: Pin): string {
  return pin.warning ? `Paste the output here · ${pin.warning}` : "Paste the output here";
}

/** One entry of the icon row of a pin, left to right. */
export type IconEntry =
  /** What a queued action other than an answer was (Dismissed, Approved…), in place of the action icons. */
  | { kind: "queued"; label: string; title: string }
  /** Takes the queued answer back. */
  | { kind: "take-back"; icon: "undo"; label: string }
  /** Opens or closes the reply of a critical pin, which goes with the dismiss. */
  | { kind: "note"; icon: "reply"; label: string; pressed: boolean }
  /** An action of the kind; `disabled` while it can't be sent, `why` says what is missing. */
  | { kind: "action"; action: Action; icon: ActionIcon; label: string; disabled: boolean; why: string | null };

/**
 * The icon row of a pin (section 7): on a queued pin what was queued and the take-back icon; else the reply of a
 * critical pin, then the actions of the kind in their order. Every action carries the typed text, and its label says
 * so.
 * `shortcut` is how the primary action is sent from the field (" · Enter" where Enter sends), or "" where none.
 */
export function iconRow(pin: Pin, d: Draft | undefined, noteOpen: boolean, shortcut = " · Enter"): IconEntry[] {
  const row: IconEntry[] = [];
  if (pin.answer) {
    const a = pin.answer;
    // An answer shows in its marked option and its field; other actions say what they were.
    if (a.action !== "answer") row.push({ kind: "queued", label: QUEUED_LABEL[a.action], title: `Queued: ${queuedLine(pin, a)}` });
    row.push({ kind: "take-back", icon: "undo", label: "Take the answer back" });
    return row;
  }
  const text = !!d?.text?.trim();
  // A task and an approval have their own reply icon, which opens the field when it is empty, so a note icon beside it
  // would do the same (the user, 2026-12-02).
  if (!NO_FIELD.has(pin.kind) && !FIELD_SHOWN.has(pin.kind) && pin.kind !== "task" && pin.kind !== "approval") {
    const open = showField(pin, d, noteOpen);
    // A critical pin takes no answer of its own: its reply goes with the dismiss (the user, 2026-12-02).
    row.push({ kind: "note", icon: "reply", label: open ? "Close the reply" : "Reply (goes with dismiss)", pressed: open });
  }
  for (const action of ACTIONS[pin.kind]) {
    // On a decision or question the check sends the typed text (an option click queues at once), or the ticked set on
    // a pin with `multiple`; on a free-form pin, the value its frame saved (the user, 2026-12-02).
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
    // Enter in the field is a shortcut for this icon, never the only way (the user, 2026-12-02).
    else if (action === PRIMARY[pin.kind] && !NO_FIELD.has(pin.kind)) label += shortcut;
    const icon = action === "answer" && (pin.kind === "decision" || pin.kind === "question" || pin.kind === "html") ? "check" : ICON[action];
    // A free-form pin has no field to open: its check waits for the frame to save a value.
    row.push({ kind: "action", action, icon, label, disabled: over || (!!why && pin.kind === "html"), why });
  }
  return row;
}

/**
 * What a press on an action icon does with the draft as it is at the press: send, open the text field (a missing
 * text, or nothing ticked or typed), or nothing (a free-form pin without a saved value).
 */
export function pressAction(pin: Pin, action: Action, d: Draft | undefined): "send" | "open-field" | "none" {
  const why = canSend(pin, action, d);
  if (!why) return "send";
  return pin.kind === "html" ? "none" : "open-field";
}

/** The title of a single-choice option button. */
export function optionTitle(pin: Pin, d: Draft | undefined, queued: boolean): string {
  if (queued) return "Queued; click to take it back";
  if (pin.answer) return "Answer this instead";
  return d?.text?.trim() ? "Answer with this option and the text below" : "Answer with this option";
}

/** The hint under the checkboxes of a pin with `multiple`. */
export function multiHint(pin: Pin): string {
  return `${pin.maxChoices ? `tick up to ${pin.maxChoices}` : "tick any"}, then send with the check`;
}
