import type { Board, Draft, Pin } from "../../shared/board/types";

export const toReport = (pin: Pin): boolean => !!(pin.changed || pin.unseen);

/**
 * A local draft gives way to the store once the store has caught up with it, and to the answer of a queued pin unless
 * a tick on that pin is taking the answer back.
 */
export function reconcileDrafts(
  local: ReadonlyMap<string, Draft>,
  board: Board | null,
  saving: (pin: string) => boolean,
  redrafting: (pin: string) => boolean,
): Map<string, Draft> {
  const out = new Map(local);
  const ids = new Set(board?.pins.map((p) => p.id) ?? []);
  for (const id of out.keys()) if (!ids.has(id)) out.delete(id);
  for (const p of board?.pins ?? []) {
    const l = out.get(p.id);
    if (l && !saving(p.id) && JSON.stringify(l) === JSON.stringify(p.draft ?? {})) out.delete(p.id);
    if (p.answer && !redrafting(p.id)) out.delete(p.id);
  }
  return out;
}

export function editedDraft(pin: Pin, current: Draft | undefined, change: Partial<Draft>): Draft {
  const d: Draft = { ...(current ?? {}), ...change, revision: pin.revision };
  for (const k of Object.keys(d) as (keyof Draft)[]) if (d[k] === undefined || d[k] === "") delete d[k];
  return d;
}
