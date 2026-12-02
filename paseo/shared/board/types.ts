// Generated from web/src by `npm run sync` (scripts/sync-board.mjs). Edit web/src, not this copy.
// Board JSON and its parts, docs/contracts.md sections 2 to 4.

export type Kind = "decision" | "critical" | "status" | "approval" | "task" | "question" | "html";
export type Action = "answer" | "acknowledge" | "dismiss" | "approve" | "reject" | "done" | "rephrase";
export type LinkKind = "issue" | "commit" | "file" | "message" | "transcript" | "url";
export type ThemeMode = "light" | "dark";
export type Capability = "open-link" | "open-session";
/** Set by the agent on a decision or question. */
export type Badge = "blocker" | "default" | "later";

export interface Link {
  kind: LinkKind;
  target: string;
  label?: string;
}

export interface Option {
  id: string;
  label: string;
  description?: string;
}

export interface Attachment {
  name: string;
  type: "diff" | "text" | "image";
  content?: string;
  size?: number;
}

export interface Source {
  agent: string;
  name?: string;
  transcript?: string;
}

/** What the user typed or picked and hasn't sent (section 4). */
export interface Draft {
  revision: number;
  choice?: string;
  /** The options picked on a pin with `multiple`, in place of `choice`. */
  choices?: string[];
  text?: string;
  output?: string;
  value?: unknown;
}

/** What the user sent, queued until it is delivered or taken (section 4). */
export interface Answer extends Draft {
  action: Action;
  /** The label of the chosen option, where the core gives it. */
  label?: string;
  at?: string;
}

/** The content fields of a pin, as they are now or as they were before the latest update. */
export interface Wording {
  summary?: string;
  detail?: string;
  links?: Link[];
  options?: Option[];
  /** Set by the agent: the user may pick several options, at most `maxChoices` when given. */
  multiple?: boolean;
  maxChoices?: number;
  /** Set by the agent on a decision or question: blocker, going with a default, or needed later. */
  badge?: Badge;
  attachments?: Attachment[];
  command?: string;
  paste?: boolean;
  warning?: string;
  source?: Source;
  html?: string;
}

export interface Pin extends Wording {
  id: string;
  kind: Kind;
  summary: string;
  from: { agent: string; name?: string };
  createdAt: string;
  updatedAt: string;
  revision: number;
  previous?: Wording & { revision: number };
  changed?: boolean;
  /** a new pin not reported seen yet */
  unseen?: boolean;
  draft?: Draft;
  answer?: Answer;
  rephrase?: { note?: string; at: string };
}

export interface Board {
  id: string;
  owner?: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
  /** When answers last left the queue (delivered to the agent or taken with board_take). */
  flushedAt?: string;
  lastPin?: number;
  pins: Pin[];
}

export interface BoardSummary {
  id: string;
  owner?: string;
  name?: string;
  pins: number;
  queued: number;
  updatedAt: string;
}
