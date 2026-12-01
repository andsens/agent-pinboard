import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * The agent label that mirrors which board an agent owns (docs/contracts.md, sections 3 and 9). The value is the
 * board ID; an empty value means no board, since a Paseo label can't be removed through the CLI.
 */
export const BOARD_LABEL = "agent-pinboard.board";

/** The name the core's MCP server (contract section 6) goes by in every agent the plugin equips. */
export const MCP_SERVER = "pinboard";

/** The agent panel that shows the board of one agent. */
export const BOARD_PANEL = "board";

/** One board as `GET /api/boards` lists it (contract section 7). */
export const BoardSummarySchema = z.object({
  id: z.string(),
  owner: z.string().optional(),
  name: z.string().optional(),
  pins: z.number(),
  queued: z.number(),
});
export type BoardSummary = z.infer<typeof BoardSummarySchema>;

/**
 * The boards of the core and its base URL: one event right away (once the core runs), then one on every change.
 * `error` says why there is no core, with `boards` empty.
 */
export const boardsSubscription = defineSubscription({
  name: "boards.watch",
  input: z.object({}),
  event: z.object({
    base: z.string().nullable(),
    boards: z.array(BoardSummarySchema),
    error: z.string().optional(),
  }),
});

/** The base URL of the core (the view is served at its root); starts the core on first use. */
export const coreUrlRpc = defineRpc({
  name: "core.url",
  input: z.object({}),
  output: z.object({ url: z.string() }),
});

/** Go (contract sections 4 and 9): flush the queue of a board and send the flush text to its owner. */
export const GoResultSchema = z.object({ ok: z.boolean(), count: z.number(), message: z.string() });
export type GoResult = z.infer<typeof GoResultSchema>;
export const goRpc = defineRpc({
  name: "board.go",
  input: z.object({ board: z.string().min(1) }),
  output: GoResultSchema,
});

/** The plugin settings. */
export const pinboardSettings = defineSettings({
  id: "pinboard",
  scope: "host",
  version: 1,
  schema: z.object({
    /** The agent-pinboard binary: a path or a name on PATH. Empty: the one shipped with the plugin, else PATH. */
    binary: z.string().default(""),
    /** `--state` for the core. Empty: `$XDG_STATE_HOME/agent-pinboard`. */
    state: z.string().default(""),
    /**
     * A core that runs elsewhere, such as `agent-pinboard serve --dev web`, used instead of starting one. Its MCP
     * server, API and view are all taken from there.
     */
    coreUrl: z.string().default(""),
    /** The paseo CLI, for writing the board label (the plugin SDK has no label write). Empty: the default. */
    paseoCli: z.string().default(""),
  }),
});
export type PinboardSettings = z.infer<typeof pinboardSettings.schema>;
