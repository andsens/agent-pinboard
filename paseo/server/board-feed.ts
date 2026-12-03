import type { Board } from "../shared/board/types";
import type { BoardSummary } from "../shared/contracts";

/** What a subscriber of `board.watch` gets: the board the agent owns, or null while it owns none. */
export interface BoardFeedEvent {
  board: Board | null;
  /** Why there are no boards, such as a store that could not be opened. */
  error?: string;
}

interface Watcher {
  agent: string;
  push(event: BoardFeedEvent): void;
  /** The last event sent, as JSON, so an unchanged board goes out once. */
  last: string;
  /** A read runs; `again` asks for one more after it. */
  running: boolean;
  again: boolean;
}

/**
 * The board of each agent with an open native board (the agent panel): found by owner in the board list, read
 * whole when the list moves it or the store reports a change to it, and pushed when it changed.
 */
export class BoardFeed {
  private watchers = new Set<Watcher>();
  private boards: BoardSummary[] | null = null;
  private error: string | undefined;

  constructor(
    private readonly readBoard: (id: string) => Promise<Board | null>,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Follows the board of `agent`; returns the function that stops it. */
  add(agent: string, push: (event: BoardFeedEvent) => void): () => void {
    const w: Watcher = { agent, push, last: "", running: false, again: false };
    this.watchers.add(w);
    if (this.boards || this.error) void this.refresh(w);
    return () => this.watchers.delete(w);
  }

  /** A new board list. */
  setBoards(boards: BoardSummary[]): void {
    const before = this.boards;
    this.boards = boards;
    this.error = undefined;
    for (const w of this.watchers) {
      if (!before || this.boardOf(w.agent, before) !== this.boardOf(w.agent, boards)) void this.refresh(w);
    }
  }

  /** There are no boards to give: `error` says why. */
  setError(error: string): void {
    this.boards = null;
    this.error = error;
    for (const w of this.watchers) void this.refresh(w);
  }

  /** The store changed board `id`. */
  boardChanged(id: string): void {
    if (!this.boards) return;
    for (const w of this.watchers) {
      if (this.boardOf(w.agent, this.boards) === id) void this.refresh(w);
    }
  }

  clear(): void {
    this.watchers.clear();
  }

  private boardOf(agent: string, boards: BoardSummary[]): string | null {
    return boards.find((b) => b.owner === agent)?.id ?? null;
  }

  private send(w: Watcher, event: BoardFeedEvent): void {
    const key = JSON.stringify(event);
    if (key === w.last || !this.watchers.has(w)) return;
    w.last = key;
    w.push(event);
  }

  private async refresh(w: Watcher): Promise<void> {
    if (w.running) {
      w.again = true;
      return;
    }
    w.running = true;
    try {
      do {
        w.again = false;
        if (!this.boards) {
          this.send(w, { board: null, ...(this.error ? { error: this.error } : {}) });
          continue;
        }
        const id = this.boardOf(w.agent, this.boards);
        if (!id) {
          this.send(w, { board: null });
          continue;
        }
        try {
          const board = await this.readBoard(id);
          // A list that moved on meanwhile asks again; a board that went (deleted) is no board.
          if (!w.again) this.send(w, { board: board?.owner === w.agent ? board : null });
        } catch (error) {
          this.log(`reading board ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } while (w.again && this.watchers.has(w));
    } finally {
      w.running = false;
    }
  }
}
