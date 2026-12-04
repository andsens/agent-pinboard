import type { Board } from "../shared/board/types";
import type { BoardSummary } from "../shared/contracts";

export interface BoardFeedEvent {
  board: Board | null;
  error?: string;
}

interface Watcher {
  agent: string;
  push(event: BoardFeedEvent): void;
  /** The last event sent, as JSON, so an unchanged board goes out once. */
  last: string;
  running: boolean;
  again: boolean;
}

export class BoardFeed {
  private watchers = new Set<Watcher>();
  private boards: BoardSummary[] | null = null;
  private error: string | undefined;

  constructor(
    private readonly readBoard: (id: string) => Promise<Board | null>,
    private readonly log: (message: string) => void = () => {},
  ) {}

  add(agent: string, push: (event: BoardFeedEvent) => void): () => void {
    const w: Watcher = { agent, push, last: "", running: false, again: false };
    this.watchers.add(w);
    if (this.boards || this.error) void this.refresh(w);
    return () => this.watchers.delete(w);
  }

  setBoards(boards: BoardSummary[]): void {
    const before = this.boards;
    this.boards = boards;
    this.error = undefined;
    for (const w of this.watchers) {
      if (!before || this.boardOf(w.agent, before) !== this.boardOf(w.agent, boards)) void this.refresh(w);
    }
  }

  setError(error: string): void {
    this.boards = null;
    this.error = error;
    for (const w of this.watchers) void this.refresh(w);
  }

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
          // A newer request overtook this read; meanwhile the board may also have been deleted or moved.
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
