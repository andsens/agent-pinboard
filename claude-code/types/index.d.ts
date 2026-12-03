/** The board this session owns, with the counts the band shows; null while it owns none. */
export type BoardView = { id: string; unseen: number; queued: number } | null

// Board JSON and its parts, docs/contracts.md sections 2 to 4, as far as the pane draws them.

export type Kind = 'decision' | 'critical' | 'status' | 'approval' | 'task' | 'question'
export type Action = 'answer' | 'acknowledge' | 'dismiss' | 'approve' | 'reject' | 'done' | 'rephrase'
export type Badge = 'blocker' | 'default' | 'later'

export type Link = { kind: string; target: string; label?: string }
export type Option = { id: string; label: string; description?: string }
export type Attachment = { name: string; type: 'diff' | 'text' | 'image'; content?: string; size?: number }
export type Source = { agent: string; name?: string; transcript?: string }

export type Draft = {
  revision?: number
  choice?: string
  choices?: string[]
  text?: string
  output?: string
}

export type Answer = Draft & { action: Action; at?: string }

export type Wording = {
  summary?: string
  detail?: string
  links?: Link[]
  options?: Option[]
  multiple?: boolean
  maxChoices?: number
  badge?: Badge
  attachments?: Attachment[]
  command?: string
  paste?: boolean
  warning?: string
  source?: Source
}

export type Pin = Wording & {
  id: string
  kind: Kind
  summary: string
  from: { agent: string; name?: string }
  createdAt: string
  updatedAt: string
  revision: number
  previous?: Wording & { revision: number }
  changed?: boolean
  unseen?: boolean
  draft?: Draft
  answer?: Answer
  rephrase?: { note?: string; at: string }
}

export type Board = {
  id: string
  owner?: string
  name?: string
  createdAt: string
  updatedAt: string
  flushedAt?: string
  pins: Pin[]
}

/** The board the pane draws: Board JSON of the board this session owns; null while it owns none. */
export type BoardData = Board | null

/** What the pane has unfolded, by pin ID: the detail, attachments and earlier wording. */
export type Folds = Record<string, { detail?: boolean; attachments?: boolean; previous?: boolean }>

declare module 'claude-code' {
  interface PluginState {
    pinboard: {
      board: BoardView
      boardData: Shaped<BoardData>
      folds: Shaped<Folds>
      // The pane's last error, shown on its top line until the next write that works.
      error: string
      // The sessions whose conversation was handed the rules as a note, newest last.
      noted: string[]
    }
  }
}
