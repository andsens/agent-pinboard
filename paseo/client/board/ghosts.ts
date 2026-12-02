import type { Pin } from "../../shared/board/types";

/** A pin as a region shows it: on the board, or a ghost that left and stays in place for a moment. */
export interface Shown {
  pin: Pin;
  ghost: boolean;
}

/**
 * The pins of a region with the ghosts kept in place (contract section 7): a pin that left the board stays where it
 * was, after the pin it followed, until `drop` is set (no interaction for a moment); then every ghost goes at once.
 * A pin back on the board shows as itself again.
 */
export function withGhosts(before: readonly Shown[], pins: readonly Pin[], drop: boolean): Shown[] {
  const now = new Set(pins.map((p) => p.id));
  const after = new Map<string | null, Shown[]>();
  if (!drop) {
    let anchor: string | null = null;
    for (const s of before) {
      if (now.has(s.pin.id)) anchor = s.pin.id;
      else after.set(anchor, [...(after.get(anchor) ?? []), { pin: s.pin, ghost: true }]);
    }
  }
  const out: Shown[] = [...(after.get(null) ?? [])];
  for (const p of pins) out.push({ pin: p, ghost: false }, ...(after.get(p.id) ?? []));
  return out;
}

/** Whether a list has a pin that left; the caller starts the countdown only then. */
export function hasGhosts(list: readonly Shown[]): boolean {
  return list.some((s) => s.ghost);
}
