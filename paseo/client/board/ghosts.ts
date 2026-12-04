import type { Pin } from "../../shared/board/types";

export interface Shown {
  pin: Pin;
  ghost: boolean;
}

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

export function hasGhosts(list: readonly Shown[]): boolean {
  return list.some((s) => s.ghost);
}
