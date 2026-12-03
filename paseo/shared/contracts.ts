import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { Board } from "./board/types";

/**
 * The agent label that mirrors which board an agent owns (docs/contracts.md, sections 3 and 7). The value is the
 * board ID; an empty value means no board, since a Paseo label can't be removed through the CLI.
 */
export const BOARD_LABEL = "pinboard.board";

/** The agent panel that shows the board of one agent. */
export const BOARD_PANEL = "board";

/** One board of the board list. */
export const BoardSummarySchema = z.object({
  id: z.string(),
  owner: z.string().optional(),
  name: z.string().optional(),
  pins: z.number(),
  queued: z.number(),
  /** Pins without a queued answer that are new or changed and the user hasn't seen; left out when none. */
  unseen: z.number().optional(),
  /** The time of the newest queued answer (RFC 3339); left out while nothing is queued. */
  answeredAt: z.string().optional(),
});
export type BoardSummary = z.infer<typeof BoardSummarySchema>;

/**
 * The boards: one event right away (once the store is open), then one on every change. `error` says why there are
 * no boards, such as a store that could not be opened, with `boards` empty.
 */
export const boardsSubscription = defineSubscription({
  name: "boards.watch",
  input: z.object({}),
  event: z.object({
    boards: z.array(BoardSummarySchema),
    error: z.string().optional(),
  }),
});

/** The board an agent owns, whole, for the native board (the agent panel); `board` null while it owns none. */
export const boardSubscription = defineSubscription({
  name: "board.watch",
  input: z.object({ agent: z.string().min(1) }),
  event: z.object({
    board: z
      .custom<Board>(
        (v) =>
          !!v &&
          typeof v === "object" &&
          typeof (v as { id?: unknown }).id === "string" &&
          Array.isArray((v as { pins?: unknown }).pins),
      )
      .nullable(),
    error: z.string().optional(),
  }),
});

const DraftSchema = z.object({
  revision: z.number().int(),
  choice: z.string().optional(),
  choices: z.array(z.string()).optional(),
  text: z.string().optional(),
  output: z.string().optional(),
});
const AnswerSchema = DraftSchema.extend({
  action: z.enum(["answer", "acknowledge", "dismiss", "approve", "reject", "done", "rephrase"]),
});

/** Stores the draft of a pin; `draft` null drops it (contract section 4). */
export const pinDraftRpc = defineRpc({
  name: "pin.draft",
  input: z.object({ board: z.string(), pin: z.string(), draft: DraftSchema.nullable() }),
  output: z.object({}),
});

/**
 * Queues an answer, replacing a queued one; `answer` null takes the queued answer back, which makes it the draft again.
 * `seen` also reports the pin seen, as answering a changed or new pin does (contract section 4).
 */
export const pinAnswerRpc = defineRpc({
  name: "pin.answer",
  input: z.object({ board: z.string(), pin: z.string(), answer: AnswerSchema.nullable(), seen: z.boolean().optional() }),
  output: z.object({}),
});

/** Reports a changed or new pin seen. */
export const pinSeenRpc = defineRpc({
  name: "pin.seen",
  input: z.object({ board: z.string(), pin: z.string() }),
  output: z.object({}),
});

/** An image attachment of an approval: its content type and bytes in base64, for a `data:` URL. */
export const attachmentRpc = defineRpc({
  name: "pin.attachment",
  input: z.object({ board: z.string(), pin: z.string(), n: z.number().int().min(0) }),
  output: z.object({ type: z.string(), data: z.string() }),
});

/** The state directory of the boards; opens the store on first use and fails while it can't be opened. */
export const storeRpc = defineRpc({
  name: "store.state",
  input: z.object({}),
  output: z.object({ state: z.string() }),
});

/** The plugin settings. */
export const pinboardSettings = defineSettings({
  id: "pinboard",
  scope: "host",
  version: 1,
  schema: z.object({
    /** The state directory of the boards. Empty: `paseo` in the state directory of pinboard for the system. */
    state: z.string().default(""),
    /** The paseo CLI, for writing the board label (the plugin SDK has no label write). Empty: the default. */
    paseoCli: z.string().default(""),
  }),
});
export type PinboardSettings = z.infer<typeof pinboardSettings.schema>;
