import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { Board } from "./board/types";

/** An empty value means no board: the paseo CLI can't remove a label. */
export const BOARD_LABEL = "pinboard.board";

export const BOARD_PANEL = "board";

export const BoardSummarySchema = z.object({
  id: z.string(),
  owner: z.string().optional(),
  name: z.string().optional(),
  pins: z.number(),
  queued: z.number(),
  unseen: z.number().optional(),
  answeredAt: z.string().optional(),
});
export type BoardSummary = z.infer<typeof BoardSummarySchema>;

export const boardsSubscription = defineSubscription({
  name: "boards.watch",
  input: z.object({}),
  event: z.object({
    boards: z.array(BoardSummarySchema),
    error: z.string().optional(),
  }),
});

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

export const pinDraftRpc = defineRpc({
  name: "pin.draft",
  input: z.object({ board: z.string(), pin: z.string(), draft: DraftSchema.nullable() }),
  output: z.object({}),
});

export const pinAnswerRpc = defineRpc({
  name: "pin.answer",
  input: z.object({ board: z.string(), pin: z.string(), answer: AnswerSchema.nullable(), seen: z.boolean().optional() }),
  output: z.object({}),
});

export const pinSeenRpc = defineRpc({
  name: "pin.seen",
  input: z.object({ board: z.string(), pin: z.string() }),
  output: z.object({}),
});

export const attachmentRpc = defineRpc({
  name: "pin.attachment",
  input: z.object({ board: z.string(), pin: z.string(), n: z.number().int().min(0) }),
  output: z.object({ type: z.string(), data: z.string() }),
});

export const storeRpc = defineRpc({
  name: "store.state",
  input: z.object({}),
  output: z.object({ state: z.string() }),
});

export const pinboardSettings = defineSettings({
  id: "pinboard",
  scope: "host",
  version: 1,
  schema: z.object({
    state: z.string().default(""),
    paseoCli: z.string().default(""),
  }),
});
export type PinboardSettings = z.infer<typeof pinboardSettings.schema>;
