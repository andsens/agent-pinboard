import type { BoardSummary } from "../shared/contracts";
import { type Board, BoardError, type BoardSummary as StoreSummary } from "./board/src/index";

/** How long a burst of board changes is gathered into one read. */
const SETTLE_MS = 100;

/** A board of the store list as the subscribers get it: `unseen` left out at 0, no `updatedAt`. */
export function summary(b: StoreSummary): BoardSummary {
  return {
    id: b.id,
    ...(b.owner ? { owner: b.owner } : {}),
    ...(b.name ? { name: b.name } : {}),
    pins: b.pins,
    queued: b.queued,
    ...(b.unseen > 0 ? { unseen: b.unseen } : {}),
    ...(b.answeredAt ? { answeredAt: b.answeredAt } : {}),
  };
}

/** The list entry of one board, counted as `Store.list` counts it. */
export function summaryOf(b: Board): StoreSummary {
  let queued = 0;
  let unseen = 0;
  let answeredAt: string | undefined;
  for (const p of b.pins) {
    if (!p.answer) {
      if (p.changed || p.unseen) unseen++;
      continue;
    }
    queued++;
    const at = p.answer.at;
    if (at && (answeredAt === undefined || Date.parse(at) > Date.parse(answeredAt))) answeredAt = at;
  }
  return {
    id: b.id,
    ...(b.owner ? { owner: b.owner } : {}),
    ...(b.name ? { name: b.name } : {}),
    pins: b.pins.length,
    queued,
    unseen,
    updatedAt: b.updatedAt,
    ...(answeredAt !== undefined ? { answeredAt } : {}),
  };
}

/** Newest update first, as `Store.list` orders them. */
const order = (a: StoreSummary, b: StoreSummary) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export interface ListSource {
  list(): Promise<StoreSummary[]>;
  get(id: string): Promise<Board>;
}

/**
 * The board list of the store, read whole at first and after a change that shows in the list (a board created,
 * deleted, renamed or given another owner); after any other change only the boards that changed are read. A burst of
 * changes is gathered into one read. `onBoards` hears each list that differs from the one before.
 */
export class BoardList {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private boards: StoreSummary[] = [];
  private last = "";
  private stopped = false;
  /** What the next read covers: everything, or these boards. */
  private whole = true;
  private readonly dirty = new Set<string>();
  // one read at a time, so an older list never lands after a newer one
  private reading = false;
  private again = false;

  constructor(
    private readonly source: ListSource,
    private readonly onBoards: (boards: BoardSummary[]) => void,
    private readonly log: (message: string) => void = () => {},
    private readonly settleMs = SETTLE_MS,
  ) {
    void this.read();
  }

  /** The store changed `board`; `list` when the change shows in the list. */
  changed(board: string, list: boolean): void {
    if (this.stopped) return;
    if (list) this.whole = true;
    else this.dirty.add(board);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.read();
    }, this.settleMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async next(): Promise<StoreSummary[]> {
    const whole = this.whole;
    const dirty = [...this.dirty];
    this.whole = false;
    this.dirty.clear();
    if (whole) return this.source.list();
    const boards = [...this.boards];
    for (const id of dirty) {
      let board: Board;
      try {
        board = await this.source.get(id);
      } catch (error) {
        // gone meanwhile: the whole list says what is left
        if (error instanceof BoardError && error.status === 404) return this.source.list();
        throw error;
      }
      const i = boards.findIndex((b) => b.id === id);
      if (i < 0) return this.source.list();
      boards[i] = summaryOf(board);
    }
    return boards.sort(order);
  }

  private async read(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    try {
      do {
        this.again = false;
        try {
          this.boards = await this.next();
          const out = this.boards.map(summary);
          const key = JSON.stringify(out);
          if (this.stopped || key === this.last) continue;
          this.last = key;
          this.onBoards(out);
        } catch (error) {
          this.whole = true;
          this.log(`reading the boards: ${error instanceof Error ? error.message : String(error)}`);
        }
      } while (this.again && !this.stopped);
    } finally {
      this.reading = false;
    }
  }
}
