/** The board this session owns, as the core's board list gives it; null while it owns none. */
export type BoardView = { id: string; unseen: number; queued: number } | null

declare module 'claude-code' {
  interface PluginState {
    'agent-pinboard': { board: BoardView }
  }
}
