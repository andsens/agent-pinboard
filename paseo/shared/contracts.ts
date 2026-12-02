import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { Board } from "./board/types";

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
  /** Pins without a queued answer that are new or changed and the user hasn't seen; left out when none. */
  unseen: z.number().optional(),
  /** The time of the newest queued answer (RFC 3339); left out while nothing is queued. */
  answeredAt: z.string().optional(),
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
    base: z.string().nullable(),
    error: z.string().optional(),
  }),
});

const DraftSchema = z.object({
  revision: z.number().int(),
  choice: z.string().optional(),
  choices: z.array(z.string()).optional(),
  text: z.string().optional(),
  output: z.string().optional(),
  value: z.unknown().optional(),
});
const AnswerSchema = DraftSchema.extend({
  action: z.enum(["answer", "acknowledge", "dismiss", "approve", "reject", "done", "rephrase"]),
});

/** Stores the draft of a pin in the core; `draft` null drops it (contract section 4). */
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

/** The base URL of the core for the user (the Public URL setting when set; the view is at its root); starts the core on first use. */
export const coreUrlRpc = defineRpc({
  name: "core.url",
  input: z.object({}),
  output: z.object({ url: z.string() }),
});

/** The plugin settings. */
export const pinboardSettings = defineSettings({
  id: "pinboard",
  scope: "host",
  version: 1,
  schema: z.object({
    /**
     * The agent-pinboard binary: a path or a name on PATH. Empty: the core of the Nix package, or for a Git install the
     * core of its release, downloaded.
     */
    binary: z.string().default(""),
    /** `--state` for the core. Empty: `$XDG_STATE_HOME/agent-pinboard`. */
    state: z.string().default(""),
    /**
     * The port the core listens on, on 127.0.0.1. Empty: 48790, the same for agent-pinboard and agent-pinboard-dev, so
     * agents keep a working MCP URL across restarts and the switch. `0`: a free port, new on every start.
     */
    port: z.string().default(""),
    /**
     * More addresses for the core to listen on besides 127.0.0.1, such as the address of a sandbox that a browser on
     * the host reaches: hosts, which get the port of `port`, or host:port, separated by spaces or commas. Empty: only
     * 127.0.0.1, so a core outside a sandbox stays closed to the network. Agents keep the 127.0.0.1 MCP URL.
     */
    listen: z.string().default(""),
    /**
     * The URL of the core in what the user opens: the board link in the MCP instructions, Open in browser and the
     * frames of free-form pins on the native board. Empty: the 127.0.0.1 URL.
     */
    publicUrl: z.string().default(""),
    /**
     * A core that runs elsewhere, such as `agent-pinboard serve --dev web`, used instead of starting one. Its MCP
     * server, API and view are all taken from there.
     */
    coreUrl: z.string().default(""),
    /** The paseo CLI, for writing the board label (the plugin SDK has no label write). Empty: the default. */
    paseoCli: z.string().default(""),
    /**
     * Dev plugin only: the agent-pinboard checkout to run the core from. Empty: the checkout this plugin was installed
     * from, found in the daemon config.
     */
    checkout: z.string().default(""),
  }),
});
export type PinboardSettings = z.infer<typeof pinboardSettings.schema>;
