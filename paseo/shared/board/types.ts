// Generated from shared/board of the repo root by `npm run sync` (scripts/sync-board.mjs). Edit that, not this copy.
export type Kind = "decision" | "critical" | "status" | "approval" | "task" | "question";
export type Action = "answer" | "acknowledge" | "dismiss" | "approve" | "reject" | "done" | "rephrase";
export type LinkKind = "issue" | "commit" | "file" | "message" | "transcript" | "url";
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

export interface Draft {
  revision: number;
  choice?: string;
  choices?: string[];
  text?: string;
  output?: string;
}

export interface Answer extends Draft {
  action: Action;
  at?: string;
}

export interface Wording {
  summary?: string;
  detail?: string;
  links?: Link[];
  options?: Option[];
  multiple?: boolean;
  maxChoices?: number;
  badge?: Badge;
  attachments?: Attachment[];
  command?: string;
  paste?: boolean;
  warning?: string;
  source?: Source;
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
  flushedAt?: string;
  lastPin?: number;
  pins: Pin[];
}
