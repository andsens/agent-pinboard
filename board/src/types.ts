/** In the order the tools list them. */
export const KINDS = ["decision", "critical", "status", "approval", "task", "question"] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_LEAK_OLD = "leak";

export type Action = "answer" | "acknowledge" | "dismiss" | "approve" | "reject" | "done" | "rephrase";

export const LINK_KINDS = ["issue", "commit", "file", "message", "transcript", "url"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const BADGES = ["blocker", "default", "later"] as const;
export type Badge = (typeof BADGES)[number];

export const CAPS = {
  summary: 160,
  detail: 4000,
  links: 10,
  linkLabel: 80,
  linkTarget: 500,
  name: 60,
  agent: 200,
  options: 6,
  optionId: 20,
  optionLabel: 60,
  optionDescription: 160,
  attachments: 5,
  attachmentName: 80,
  attachmentContent: 32000,
  imageBytes: 5 * 1024 * 1024,
  command: 2000,
  warning: 160,
  answerText: 4000,
  output: 16000,
  reason: 160,
  boardName: 60,
  dismissed: 20,
} as const;

export const ACTIONS: Record<Kind, readonly Action[]> = {
  decision: ["answer", "rephrase", "dismiss"],
  critical: ["acknowledge"],
  status: ["dismiss"],
  approval: ["approve", "reject", "answer", "rephrase"],
  task: ["done", "answer", "rephrase", "dismiss"],
  question: ["answer", "rephrase", "dismiss"],
};

export const KIND_FIELDS: Record<Kind, readonly string[]> = {
  decision: ["options", "multiple", "maxChoices", "badge"],
  critical: [],
  status: [],
  approval: ["attachments"],
  task: ["command", "paste", "warning"],
  question: ["options", "multiple", "maxChoices", "badge", "source"],
};

export function isKind(kind: string): kind is Kind {
  return (KINDS as readonly string[]).includes(kind);
}

export interface Link {
  kind: string;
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
  type: string;
  content?: string;
  path?: string;
  size?: number;
}

export interface Source {
  agent: string;
  name?: string;
  transcript?: string;
}

export interface Content {
  summary: string;
  detail?: string;
  links?: Link[];
  options?: Option[];
  multiple?: boolean;
  maxChoices?: number;
  badge?: string;
  attachments?: Attachment[];
  command?: string;
  paste?: boolean;
  warning?: string;
  source?: Source;
}

/** A draft has no `action` and no `at`. */
export interface Reply {
  revision: number;
  action?: string;
  choice?: string;
  choices?: string[];
  text?: string;
  output?: string;
  at?: string;
}

export type ReplyInput = Omit<Reply, "revision" | "at"> & { revision?: number };

export interface Rephrase {
  note: string;
  at: string;
}

export interface Pin extends Content {
  id: string;
  /** A kind another version stored loads as it is. */
  kind: string;
  from: { agent: string; name?: string };
  createdAt: string;
  updatedAt: string;
  revision: number;
  previous?: Content & { revision: number };
  changed?: boolean;
  unseen?: boolean;
  draft?: Reply;
  answer?: Reply;
  rephrase?: Rephrase;
}

export interface Board {
  id: string;
  owner?: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
  flushedAt?: string;
  lastPin: number;
  pins: Pin[];
  dismissed?: Pin[];
  flushed?: Pin[];
}

export interface BoardSummary {
  id: string;
  owner?: string;
  name?: string;
  pins: number;
  queued: number;
  unseen: number;
  updatedAt: string;
  answeredAt?: string;
}

export interface AnswerOut {
  pin: string;
  kind: string;
  summary: string;
  action: string;
  revision: number;
  pinRevision: number;
  choice?: string;
  label?: string;
  choices?: string[];
  labels?: string[];
  text?: string;
  output?: string;
  source?: Source;
  file?: string;
  size?: number;
  head?: string;
}

export interface PinBrief {
  id: string;
  kind: string;
  summary: string;
  revision: number;
  badge?: string;
  queued?: boolean;
  draft?: boolean;
  rephrase?: Rephrase;
}

export interface AnswerFile {
  pin: string;
  revision: number;
  path: string;
  size: number;
}

export interface ReadResult {
  board: string | null;
  name?: string;
  pins?: PinBrief[];
  queued: number;
  files?: AnswerFile[];
}

export interface TakeResult {
  board: string | null;
  answers: AnswerOut[];
  missing?: string[];
  left: number;
}

export interface ClaimResult {
  board: string;
  name?: string;
  pins: number;
  from?: string;
}

export interface FlushResult {
  /** Empty when nothing was queued. */
  text: string;
  answers: AnswerOut[];
}
