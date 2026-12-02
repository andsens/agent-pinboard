import type { Board } from "../shared/board/types";
import type { BoardSummary } from "../shared/contracts";

/** What a subscriber of `board.watch` gets: the board the agent owns, or null while it owns none. */
export interface BoardFeedEvent {
  board: Board | null;
  /**
   * The base URL of the core the board came from, for what the user opens (the Public URL setting when set); null
   * before there is one.
   */
  base: string | null;
  error?: string;
}

interface Watcher {
  agent: string;
  push(event: BoardFeedEvent): void;
  /** The last event sent, as JSON, so an unchanged board goes out once. */
  last: string;
  /** A fetch runs; `again` asks for one more after it. */
  running: boolean;
  again: boolean;
}

/**
 * The board of each agent with an open native board (the agent panel): found by owner in the board list of the core,
 * fetched whole when the list moves it or the core reports a change to it, and pushed when it changed.
 */
export class BoardFeed {
  private watchers = new Set<Watcher>();
  private base: string | null = null;
  private boards: BoardSummary[] = [];
  private error: string | undefined;
  /** The Public URL setting as a base, sent in place of `base` when set. */
  private view = "";

  constructor(
    private readonly fetchBoard: (base: string, id: string) => Promise<Board | null>,
    private readonly log: (message: string) => void = () => {},
  ) {}

  /** Follows the board of `agent`; returns the function that stops it. */
  add(agent: string, push: (event: BoardFeedEvent) => void): () => void {
    const w: Watcher = { agent, push, last: "", running: false, again: false };
    this.watchers.add(w);
    if (this.base || this.error) void this.refresh(w);
    return () => this.watchers.delete(w);
  }

  /** A new board list of the core at `base`. */
  setBoards(base: string, boards: BoardSummary[]): void {
    const moved = base !== this.base;
    const before = this.boards;
    this.base = base;
    this.boards = boards;
    this.error = undefined;
    for (const w of this.watchers) {
      if (moved || this.boardOf(w.agent, before) !== this.boardOf(w.agent, boards)) void this.refresh(w);
    }
  }

  /** The base URL that subscribers get in place of the one of the core; empty for that of the core. */
  setView(view: string): void {
    if (view === this.view) return;
    this.view = view;
    for (const w of this.watchers) void this.refresh(w);
  }

  /** The core has no boards to give: `error` says why. */
  setError(error: string): void {
    this.base = null;
    this.boards = [];
    this.error = error;
    for (const w of this.watchers) void this.refresh(w);
  }

  /** The core changed board `id`; null when any board may have changed (a reconnect, `event: boards`). */
  boardChanged(id: string | null): void {
    for (const w of this.watchers) {
      if (id === null || this.boardOf(w.agent, this.boards) === id) void this.refresh(w);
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
        const base = this.base;
        if (!base) {
          this.send(w, { board: null, base: null, ...(this.error ? { error: this.error } : {}) });
          continue;
        }
        const id = this.boardOf(w.agent, this.boards);
        if (!id) {
          this.send(w, { board: null, base: this.view || base });
          continue;
        }
        try {
          const board = await this.fetchBoard(base, id);
          // A list that moved on meanwhile asks again; a board that went (deleted) is no board.
          if (!w.again) this.send(w, { board: board?.owner === w.agent ? board : null, base: this.view || base });
        } catch (error) {
          this.log(`fetching board ${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      } while (w.again && this.watchers.has(w));
    } finally {
      w.running = false;
    }
  }
}
