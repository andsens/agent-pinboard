// The pin model of docs/contracts.md (sections 2 to 4): kinds, caps, and the JSON of pins, boards and answers.
// The names follow the view types in paseo/shared/board/types.ts, so the two can become one later.

/** Pin kinds, in the order the tools list them. */
export const KINDS = ["decision", "critical", "status", "approval", "task", "question"] as const;
export type Kind = (typeof KINDS)[number];

/** The name the critical kind had before: boards stored with it load as critical. */
export const KIND_LEAK_OLD = "leak";

export type Action = "answer" | "acknowledge" | "dismiss" | "approve" | "reject" | "done" | "rephrase";

export const LINK_KINDS = ["issue", "commit", "file", "message", "transcript", "url"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** Badges an agent may set on a decision or a question. */
export const BADGES = ["blocker", "default", "later"] as const;
export type Badge = (typeof BADGES)[number];

/** Caps. Text caps count characters (code points); images count bytes. */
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
  /** How many status pins the user dismissed a board keeps for pin_update. */
  dismissed: 20,
} as const;

/** Actions the user can take on a pin of each kind. */
export const ACTIONS: Record<Kind, readonly Action[]> = {
  decision: ["answer", "rephrase", "dismiss"],
  critical: ["acknowledge"],
  status: ["dismiss"],
  approval: ["approve", "reject", "answer", "rephrase"],
  task: ["done", "answer", "rephrase", "dismiss"],
  question: ["answer", "rephrase", "dismiss"],
};

/** The content fields each kind takes beside summary, detail and links. */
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

/**
 * Attachment of an approval. An image comes in with `path`; the store reads the file, keeps it beside the board
 * and sets `size` in place of `path`.
 */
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

/** What the agent writes and pin_update replaces: summary, detail, links and the kind fields. */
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

/** A draft or an answer (section 4). A draft has no `action` and no `at`. */
export interface Reply {
  revision: number;
  action?: string;
  choice?: string;
  choices?: string[];
  text?: string;
  output?: string;
  at?: string;
}

/** A draft or an answer as the user side gives it: `revision` left out means the current revision of the pin. */
export type ReplyInput = Omit<Reply, "revision" | "at"> & { revision?: number };

export interface Rephrase {
  note: string;
  at: string;
}

export interface Pin extends Content {
  id: string;
  /** One of `Kind`, or whatever kind another version stored: such a pin loads as it is. */
  kind: string;
  from: { agent: string; name?: string };
  createdAt: string;
  updatedAt: string;
  revision: number;
  previous?: Content & { revision: number };
  changed?: boolean;
  /** A new pin the view hasn't reported seen yet (never a status pin). */
  unseen?: boolean;
  draft?: Reply;
  answer?: Reply;
  rephrase?: Rephrase;
}

/**
 * Board JSON (section 3). `dismissed` holds the latest status pins the user dismissed, oldest first. `flushed`
 * holds the pins the latest flush took an answer from, as they were before it; it is in the board file only, and
 * `Store.get` leaves it out.
 */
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

/** One board in the board list. */
export interface BoardSummary {
  id: string;
  owner?: string;
  name?: string;
  pins: number;
  queued: number;
  /** The pins without a queued answer that are new or changed and not yet seen. */
  unseen: number;
  updatedAt: string;
  /** The time of the newest queued answer; left out while nothing is queued. */
  answeredAt?: string;
}

/** One answer of the queue as board_take and the flush hand it out. */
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
  /** `file`, `size` and `head` stand in for text and output when a large answer was saved to a file. */
  file?: string;
  size?: number;
  head?: string;
}

/** One pin in the answer of board_read. */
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

/** A file of a large answer, as board_read lists it. */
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
  /** The message for the owner of the board; empty when nothing was queued. */
  text: string;
  answers: AnswerOut[];
}
