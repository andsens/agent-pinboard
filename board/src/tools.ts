// The tools agents pin through, as data and as functions (docs/contracts.md section 5). A host registers each
// definition under whatever name it gives its tools and calls the function with the ID of the calling session.
import { description, TOOL_NAMES } from "./guidance";
import type { ToolName } from "./guidance";
import { asBool, asInt, asString, asStrings } from "./json";
import type { Store } from "./store";
import { BoardError, chars, goTrim, invalid } from "./text";
import type { Content } from "./types";
import { BADGES, CAPS, KINDS, LINK_KINDS } from "./types";
import { contentFields, parseContent } from "./validate";

export type JsonSchema = { [key: string]: unknown };

export interface ToolDefinition {
  /** The name without a prefix: `pin_decision`. */
  name: ToolName;
  description: string;
  inputSchema: JsonSchema;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint: boolean;
  };
}

function str(desc: string, max = 0): JsonSchema {
  const o: JsonSchema = { type: "string", description: desc };
  if (max > 0) o.maxLength = max;
  return o;
}

function object(properties: JsonSchema, ...required: string[]): JsonSchema {
  const o: JsonSchema = { type: "object", properties, additionalProperties: false };
  if (required.length > 0) o.required = required;
  return o;
}

function array(items: JsonSchema, desc: string, max: number): JsonSchema {
  const o: JsonSchema = { type: "array", items, description: desc };
  if (max > 0) o.maxItems = max;
  return o;
}

const RAW_TEXT =
  'Raw text, not JSON-escaped: write real line breaks and plain quotes, since a \\n or \\" shows as typed.';

/** The schemas of every content field; a pin tool takes those of its kind. */
function contentProps(): Record<string, JsonSchema> {
  return {
    summary: str("What the pin is about: plain text, one line, fits on a card.", CAPS.summary),
    detail: str(
      `Markdown, shown folded under the summary: context, tradeoffs, what you tried. ${RAW_TEXT}`,
      CAPS.detail,
    ),
    links: array(
      object(
        {
          kind: { type: "string", enum: [...LINK_KINDS] },
          target: str(
            "issue: an issue ID of your tracker, or the http(s) URL of the issue; commit: owner/repo@sha; file: path or path:line; message: a message ID of this session; transcript: a file path or session ID; url: an http(s) URL.",
            CAPS.linkTarget,
          ),
          label: str("", CAPS.linkLabel),
        },
        "kind",
        "target",
      ),
      "Point at your output, artifacts and files. A press opens a url on every host; a commit on GitHub and the agent of a message or transcript open where the host can; the rest is shown or copied.",
      CAPS.links,
    ),
    options: array(
      object(
        {
          id: str("Short stable ID, returned as the choice.", CAPS.optionId),
          label: str("", CAPS.optionLabel),
          description: str("", CAPS.optionDescription),
        },
        "id",
        "label",
      ),
      "Shortcut answers; a typed answer is always taken too.",
      CAPS.options,
    ),
    multiple: {
      type: "boolean",
      description:
        "Let the user pick several options; the answer then has choices in place of choice. Needs at least 2 options.",
    },
    maxChoices: {
      type: "integer",
      minimum: 2,
      maximum: CAPS.options,
      description:
        "With multiple: at most this many options, from 2 up to the number of options; left out for no limit.",
    },
    badge: {
      type: "string",
      enum: [...BADGES],
      description:
        "blocker: your work waits on the answer. default: you go on with the default stated in detail unless the user answers. later: needed before a point you name. Leave out when none fits.",
    },
    attachments: array(
      object(
        {
          name: str("", CAPS.attachmentName),
          type: { type: "string", enum: ["diff", "text", "image"] },
          content: str(`For diff and text. ${RAW_TEXT}`, CAPS.attachmentContent),
          path: str("For image: absolute path of a PNG, JPEG, WebP or GIF of at most 5 MB, read when pinned."),
        },
        "name",
        "type",
      ),
      "What the change changes.",
      CAPS.attachments,
    ),
    command: str("A command for the user to run, shown with a copy button.", CAPS.command),
    paste: { type: "boolean", description: "Show a box for pasting the output back." },
    warning: str(
      "Shown beside the paste box, for example: check the output for private data.",
      CAPS.warning,
    ),
    source: object(
      {
        agent: str("Agent ID of the worker that asked.", CAPS.agent),
        name: str("", CAPS.name),
        transcript: str("Transcript of the worker: a file path or session ID.", CAPS.linkTarget),
      },
      "agent",
    ),
  };
}

/**
 * Every tool with its description and its input schema, caps included. The descriptions name the tools with
 * `prefix` in front, as the session sees them; `name` stays bare for the host to register as it does.
 */
export function toolDefinitions(prefix = ""): ToolDefinition[] {
  const props = contentProps();
  const tools: ToolDefinition[] = [];
  for (const kind of KINDS) {
    const p: JsonSchema = { name: str("Who pins, shown on the pin.", CAPS.name) };
    for (const f of contentFields(kind)) p[f] = props[f];
    const required = kind === "question" ? ["summary", "source"] : ["summary"];
    tools.push({
      name: `pin_${kind}`,
      description: description(`pin_${kind}`, prefix),
      inputSchema: object(p, ...required),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    });
  }
  const update: JsonSchema = {
    pin: str("The pin ID."),
    ...props,
    maxChoices: {
      type: ["integer", "null"],
      minimum: 2,
      maximum: CAPS.options,
      description:
        "As for the pin tools; null takes the limit off, and so does multiple: false. Left out, the limit stays: an update that leaves fewer options than the limit gives a lower one or null.",
    },
    badge: {
      type: "string",
      enum: ["", ...BADGES],
      description: "As for the pin tools; an empty string takes the badge off.",
    },
  };
  const strings = (desc: string): JsonSchema => ({ type: "array", items: { type: "string" }, description: desc });
  tools.push(
    {
      name: "pin_update",
      description: description("pin_update", prefix),
      inputSchema: object(update, "pin"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "pin_remove",
      description: description("pin_remove", prefix),
      inputSchema: object(
        {
          pins: { type: "array", items: { type: "string" }, minItems: 1, description: "Pin IDs." },
          reason: str("Why, for the log of the plugin; shown to nobody.", CAPS.reason),
        },
        "pins",
      ),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    {
      name: "board_read",
      description: description("board_read", prefix),
      inputSchema: object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "board_take",
      description: description("board_take", prefix),
      inputSchema: object({
        pins: strings("Pin IDs whose answers to take; leave out for every answer."),
        count: {
          type: "integer",
          minimum: 0,
          description: "Take at most this many, in board order; 0 or left out for no limit.",
        },
        inline: {
          type: "boolean",
          description:
            "Hand large answers over in full instead of saving them to a file, for an agent that can't read files of the machine Pinboard runs on.",
        },
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    {
      name: "board_claim",
      description: description("board_claim", prefix),
      inputSchema: object({ board: str("The board ID to take over; leave out to create your own.") }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    {
      name: "board_transfer",
      description: description("board_transfer", prefix),
      inputSchema: object({ agent: str("Agent ID to hand the board to.", CAPS.agent) }, "agent"),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
  );
  return tools;
}

/** The note pin_update gives in `repinned`. */
export const REPINNED = "the user had dismissed this status pin; it is on the board again with this update";

/**
 * A tool as a function: the store, the ID of the calling session or agent, and the input of the call. It gives
 * the result as the JSON value the Go core answered with, keys in the same order, or throws a BoardError for a
 * mistake of the agent, which changes nothing.
 */
export type ToolFunction = (store: Store, agent: string, input?: unknown) => Promise<unknown>;

/** The caller of every tool: named, at most 200 characters, one line. */
function caller(agent: string): string {
  const id = goTrim(typeof agent === "string" ? agent : "");
  if (id === "") throw invalid("no agent: the host gives every call the ID of the calling session");
  const n = chars(id);
  if (n > CAPS.agent) {
    throw invalid(`agent: the agent ID has ${n} characters, over the ${CAPS.agent} an agent ID may have`);
  }
  if (/[\r\n]/.test(id)) throw invalid("agent: the agent ID is one line, no line breaks");
  return id;
}

function fields(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw invalid("arguments: takes an object");
  return { ...(input as Record<string, unknown>) };
}

/** Refuses arguments the tool doesn't take. */
function only(args: Record<string, unknown>, ...known: string[]): void {
  for (const k of Object.keys(args)) {
    if (!known.includes(k)) throw invalid(`${k}: this tool doesn't take it`);
  }
}

function pinTool(kind: string): ToolFunction {
  return async (store, agent, input) => {
    const id = caller(agent);
    const args = fields(input);
    const name = asString(args.name, "name");
    delete args.name;
    const content: Content = { summary: "" };
    parseContent(kind, args, content);
    return store.addPin(id, kind, content, name);
  };
}

export const tools: Record<ToolName, ToolFunction> = {
  pin_decision: pinTool("decision"),
  pin_critical: pinTool("critical"),
  pin_status: pinTool("status"),
  pin_approval: pinTool("approval"),
  pin_task: pinTool("task"),
  pin_question: pinTool("question"),

  async pin_update(store, agent, input) {
    const id = caller(agent);
    const args = fields(input);
    const pin = asString(args.pin, "pin");
    if (pin === "") throw invalid("pin: required");
    delete args.pin;
    const r = await store.updatePin(id, pin, args);
    const out: Record<string, unknown> = { pin };
    if (r.repinned) out.repinned = REPINNED;
    out.revision = r.revision;
    if (r.stale) out.stale = true;
    return out;
  },

  async pin_remove(store, agent, input) {
    const id = caller(agent);
    const args = fields(input);
    only(args, "pins", "reason");
    const r = await store.removePins(id, asStrings(args.pins, "pins"), asString(args.reason, "reason"));
    const out: Record<string, unknown> = {};
    if (r.answers.length > 0) out.answers = r.answers;
    if (r.missing.length > 0) out.missing = r.missing;
    out.removed = r.removed;
    return out;
  },

  async board_read(store, agent, input) {
    const id = caller(agent);
    only(fields(input));
    return store.read(id);
  },

  async board_take(store, agent, input) {
    const id = caller(agent);
    const args = fields(input);
    only(args, "pins", "count", "inline");
    return store.take(id, asStrings(args.pins, "pins"), asInt(args.count, "count"), asBool(args.inline, "inline"));
  },

  async board_claim(store, agent, input) {
    const id = caller(agent);
    const args = fields(input);
    only(args, "board");
    return store.claim(id, goTrim(asString(args.board, "board")));
  },

  async board_transfer(store, agent, input) {
    const id = caller(agent);
    const args = fields(input);
    only(args, "agent");
    const to = goTrim(asString(args.agent, "agent"));
    return { board: await store.transfer(id, to), owner: to };
  },
};

export function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Calls a tool by its bare name and gives what an MCP tool result carries: the result, or `{error}` with
 * `isError` for a mistake of the agent. An unknown tool and a failure of the storage throw.
 */
export async function callTool(
  store: Store,
  name: string,
  agent: string,
  input?: unknown,
): Promise<{ result: unknown; isError: boolean }> {
  if (!isToolName(name)) throw new Error(`unknown tool ${JSON.stringify(name)}`);
  try {
    return { result: await tools[name](store, agent, input), isError: false };
  } catch (e) {
    if (e instanceof BoardError) return { result: { error: e.message }, isError: true };
    throw e;
  }
}
