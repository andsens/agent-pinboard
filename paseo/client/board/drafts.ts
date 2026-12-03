import type { Board, Draft, Pin } from "../../shared/board/types";

/** A pin the board reports seen: changed, or new (contract section 4). */
export const toReport = (pin: Pin): boolean => !!(pin.changed || pin.unseen);

/**
 * Local drafts that the store has caught up with go, so the store is the source again; a queued pin shows its answer,
 * apart from one whose tick is taking the answer back right now. Returns the drafts to keep.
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

/** A change to a draft: editing makes it current (the revision of the pin as shown); empty fields go. */
export function editedDraft(pin: Pin, current: Draft | undefined, change: Partial<Draft>): Draft {
  const d: Draft = { ...(current ?? {}), ...change, revision: pin.revision };
  for (const k of Object.keys(d) as (keyof Draft)[]) if (d[k] === undefined || d[k] === "") delete d[k];
  return d;
}
