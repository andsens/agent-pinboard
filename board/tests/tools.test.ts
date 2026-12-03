// The tests of internal/server/server_test.go of the Go core (in the git history up to v0.3.0) that test what the
// tools do to a board. Each test carries the name of the Go test it ports; the tests of HTTP, the MCP transport
// and the process went with the core.
import * as fs from "node:fs";
import { expect, test } from "vitest";
import type { JsonSchema, Store } from "../src/index";
import { BoardError, callTool, CAPS, description, goJSON, toolDefinitions, TOOL_NAMES, tools } from "../src/index";
import { open } from "./helpers";

type Result = Record<string, unknown>;

/** Calls a tool as a host does and gives the result with the error flag. */
async function tool(s: Store, agent: string, name: string, args?: unknown): Promise<[Result, boolean]> {
  const { result, isError } = await callTool(s, name, agent, args);
  // the answer goes out as a JSON text block too
  expect(() => JSON.parse(goJSON(result)) as unknown).not.toThrow();
  return [result as Result, isError];
}

async function status(call: Promise<unknown>): Promise<number> {
  return call.then(
    () => 204,
    (e: unknown) => (e instanceof BoardError ? e.status : 500),
  );
}

// An agent ID over the cap is refused, where a cut one would share the board of every ID with the same start
test("TestAgentIDCap", async () => {
  const { s } = await open();
  const long = "é".repeat(CAPS.agent);
  expect((await tool(s, long, "pin_status", { summary: "s" }))[1]).toBe(false);
  for (const name of ["board_read", "pin_status"]) {
    const [out, isErr] = await tool(s, long + "x", name, {});
    expect(isErr, name).toBe(true);
    expect(out.error, name).toContain("201 characters");
  }
});

// An agent ID is one line, as setOwner and transfer hold it
test("TestAgentIDIsOneLine", async () => {
  const { s } = await open();
  const calls: Record<string, unknown> = { board_claim: {}, pin_status: { summary: "s" } };
  for (const [name, args] of Object.entries(calls)) {
    const [out, isErr] = await tool(s, "a\nb", name, args);
    expect(isErr, name).toBe(true);
    expect(out.error, name).toContain("one line");
  }
  // the refused calls left no boards
  expect(goJSON({ boards: await s.list() })).toBe(`{"boards":[]}`);
});

// pin_update says how to take a limit on the choices off, and takes null for it
test("TestUpdateSchemaTakesMaxChoicesOff", async () => {
  const { s } = await open();
  const update = toolDefinitions().find((t) => t.name === "pin_update");
  const mc = (update?.inputSchema.properties as Record<string, JsonSchema>).maxChoices as JsonSchema;
  expect(mc.type).toContain("null");
  expect(mc.description).toContain("null");
  expect(description("pin_update")).toContain("maxChoices: null");
  const three = [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
    { id: "c", label: "C" },
  ];
  const [pinned] = await tool(s, "a", "pin_decision", { summary: "Which?", multiple: true, maxChoices: 3, options: three });
  const [out, isErr] = await tool(s, "a", "pin_update", { pin: pinned.pin, maxChoices: null, options: three.slice(0, 2) });
  expect(isErr, JSON.stringify(out)).toBe(false);
});

test("TestSchemasCarryCaps", () => {
  const defs = toolDefinitions();
  expect(defs).toHaveLength(TOOL_NAMES.length);
  const props = (name: string): Record<string, JsonSchema> =>
    defs.find((t) => t.name === name)?.inputSchema.properties as Record<string, JsonSchema>;
  expect(props("pin_decision").summary?.maxLength).toBe(160);
  expect(props("pin_decision").options?.maxItems).toBe(6);
  for (const name of ["pin_decision", "pin_question"]) {
    expect(props(name).maxChoices?.maximum, name).toBe(6);
    expect(props(name).multiple, name).toBeDefined();
  }
  expect(props("pin_critical").options).toBeUndefined();
  expect(props("pin_task").command?.maxLength).toBe(2000);
  // Tool examples are JSON, so agents escaped line breaks and quotes in the raw text of a field.
  expect(props("pin_decision").detail?.description).toContain("not JSON-escaped");
});

// The tool parts of TestProtocol: an unknown tool is no tool result, and a call without an agent is a tool error
test("TestProtocol", async () => {
  const { s } = await open();
  await expect(callTool(s, "nope", "a", {})).rejects.toThrowError("unknown tool");
  expect((await tool(s, "", "board_read"))[1]).toBe(true);
  expect((await tool(s, "  ", "pin_status", { summary: "s" }))[1]).toBe(true);
});

// TestEvents without the stream: a change reports the board, and a new board reports the list too
test("TestEvents", async () => {
  const events: [string, boolean][] = [];
  const { s } = await open(undefined, { onChange: (board, list) => events.push([board, list]) });
  const [out] = await tool(s, "ag", "pin_status", { summary: "x" });
  expect(events).toEqual([[out.board, true]]);
  await tool(s, "ag", "pin_status", { summary: "y" });
  expect(events[1]).toEqual([out.board, false]);
});

test("TestMCPEndToEnd", async () => {
  const { s } = await open();
  let [out, isErr] = await tool(s, "ag", "pin_decision", {
    summary: "Files or SQLite?",
    name: "Orchestrator",
    options: [
      { id: "files", label: "Files" },
      { id: "sqlite", label: "SQLite" },
    ],
  });
  expect(isErr, JSON.stringify(out)).toBe(false);
  const board = out.board as string;
  let pin = out.pin as string;

  // a cap breach is a tool error naming field and cap
  [out, isErr] = await tool(s, "ag", "pin_status", { summary: "x".repeat(161) });
  expect(isErr).toBe(true);
  expect(out.error).toContain("summary: at most 160");
  // a field the kind doesn't take is a tool error
  [out, isErr] = await tool(s, "ag", "pin_critical", { summary: "x", options: [] });
  expect(isErr).toBe(true);

  await s.putAnswer(board, pin, { action: "answer", choice: "files", text: "Keep it simple" });
  // an action the kind doesn't take
  expect(await status(s.putAnswer(board, pin, { action: "approve" }))).toBe(400);

  [out] = await tool(s, "ag", "board_read");
  expect(out.queued).toBe(1);
  [out] = await tool(s, "ag", "board_take", { pins: [pin] });
  let answers = out.answers as Result[];
  expect(answers).toHaveLength(1);
  expect(answers[0]?.label).toBe("Files");
  expect((await s.get(board)).id).toBe(board);

  // a flush by the host
  [out] = await tool(s, "ag", "pin_task", { summary: "Rebuild", command: "make", paste: true });
  pin = out.pin as string;
  await s.putAnswer(board, pin, { action: "done", output: "ok" });
  let flush = await s.flush(board);
  expect(flush.answers).toHaveLength(1);
  expect(flush.text.startsWith(`Pinboard answers (1), board ${board}:`)).toBe(true);
  // the answers go back as the host got them, through JSON
  expect(await s.unflush(board, JSON.parse(goJSON(flush.answers)) as typeof flush.answers)).toBe(1);
  await s.flush(board);

  // a large answer: saved to a file by the flush, put back in full by unflush, saved by board_take unless inline
  [out] = await tool(s, "ag", "pin_task", { summary: "Run the tests", command: "go test", paste: true });
  pin = out.pin as string;
  await s.putAnswer(board, pin, { action: "done", output: "x".repeat(2001) });
  flush = await s.flush(board);
  const file = flush.answers[0]?.file ?? "";
  expect(flush.answers).toHaveLength(1);
  expect(file).not.toBe("");
  expect(flush.text).toContain(`2.0 kB of output in ${file}`);
  expect(await s.unflush(board, flush.answers)).toBe(1);
  // the file goes with the unflush
  expect(fs.existsSync(file)).toBe(false);
  [out] = await tool(s, "ag", "board_take", { inline: true });
  answers = out.answers as Result[];
  expect(answers[0]?.output).toHaveLength(2001);
  expect(answers[0]?.file).toBeUndefined();

  // a dismissed status pin leaves at once; pin_update pins it again and says so
  [out] = await tool(s, "ag", "pin_status", { summary: "1/3 done" });
  pin = out.pin as string;
  await s.dismiss(board, pin);
  [out] = await tool(s, "ag", "board_read");
  expect(out.queued).toBe(0);
  [out, isErr] = await tool(s, "ag", "pin_update", { pin, summary: "2/3 done" });
  expect(isErr).toBe(false);
  expect(out.repinned).toBeDefined();
  await tool(s, "ag", "pin_remove", { pins: [pin], reason: "test" });

  // claim and transfer
  [out, isErr] = await tool(s, "other", "board_claim", { board });
  expect(isErr).toBe(false);
  expect(out.from).toBe("ag");
  [out, isErr] = await tool(s, "other", "board_transfer", { agent: "ag" });
  expect(isErr).toBe(false);
  expect(out.owner).toBe("ag");
  expect(goJSON(await s.setOwner(board, null))).not.toContain(`"owner"`);
  expect(goJSON(await s.setName(board, "The session"))).toContain(`"name":"The session"`);
});

// Not in the Go tests: the user side has a function for a rephrase too, and the tools are plain functions.
test("the user asks for a rephrase and the tools are callable by name", async () => {
  const { s } = await open();
  const pinned = (await tools.pin_decision(s, "ag", { summary: "Unclear?" })) as { board: string; pin: string };
  await s.rephrase(pinned.board, pinned.pin, "Which part?");
  const taken = (await tools.board_take(s, "ag")) as { answers: Result[] };
  expect(taken.answers[0]).toMatchObject({ action: "rephrase", text: "Which part?" });
  expect((await s.get(pinned.board)).pins[0]?.rephrase?.note).toBe("Which part?");
  await expect(tools.pin_update(s, "ag", { pin: pinned.pin })).rejects.toBeInstanceOf(BoardError);
});

/** What a JSON Schema of the tools asks of a value, as far as the tools use JSON Schema. Gives the first breach. */
function breach(schema: JsonSchema, v: unknown, at = "input"): string | null {
  const types = ([] as unknown[]).concat(schema.type ?? []);
  const typeOf = v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v;
  if (types.length > 0 && !types.includes(typeOf)) return `${at}: type`;
  if (Array.isArray(schema.enum) && !schema.enum.includes(v)) return `${at}: enum`;
  if (typeof v === "string" && typeof schema.maxLength === "number" && Array.from(v).length > schema.maxLength) {
    return `${at}: maxLength`;
  }
  if (typeof v === "number") {
    if (typeof schema.minimum === "number" && v < schema.minimum) return `${at}: minimum`;
    if (typeof schema.maximum === "number" && v > schema.maximum) return `${at}: maximum`;
  }
  if (Array.isArray(v)) {
    if (typeof schema.maxItems === "number" && v.length > schema.maxItems) return `${at}: maxItems`;
    if (typeof schema.minItems === "number" && v.length < schema.minItems) return `${at}: minItems`;
    for (const [i, item] of v.entries()) {
      const b = breach(schema.items as JsonSchema, item, `${at}[${i}]`);
      if (b) return b;
    }
  }
  if (typeOf === "object") {
    const props = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const k of (schema.required ?? []) as string[]) {
      if (!(k in (v as object))) return `${at}.${k}: required`;
    }
    for (const [k, x] of Object.entries(v as object)) {
      const prop = props[k];
      if (!prop) return `${at}.${k}: additionalProperties`;
      const b = breach(prop, x, `${at}.${k}`);
      if (b) return b;
    }
  }
  return null;
}

// Not in the Go tests, where the client checked the schema first: here the library is the only check, so every
// input that breaks a schema is refused by the tool too.
test("what a schema refuses the tool refuses", async () => {
  const { s } = await open();
  const schema = (name: string): JsonSchema => toolDefinitions().find((t) => t.name === name)?.inputSchema ?? {};
  const [pinned] = await tool(s, "a", "pin_decision", {
    summary: "Which?",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  });
  const pin = pinned.pin;
  const long = (n: number): string => "x".repeat(n + 1);
  const opt = { id: "a", label: "A" };
  const cases: [string, unknown][] = [
    ["pin_status", {}],
    ["pin_status", { summary: long(160) }],
    ["pin_status", { summary: 5 }],
    ["pin_status", { summary: "s", detail: long(4000) }],
    ["pin_status", { summary: "s", name: long(60) }],
    ["pin_status", { summary: "s", bogus: 1 }],
    ["pin_status", { summary: "s", command: "ls" }],
    ["pin_status", { summary: "s", links: "x" }],
    ["pin_status", { summary: "s", links: Array.from({ length: 11 }, () => ({ kind: "file", target: "a" })) }],
    ["pin_status", { summary: "s", links: [{ kind: "web", target: "a" }] }],
    ["pin_status", { summary: "s", links: [{ kind: "file" }] }],
    ["pin_status", { summary: "s", links: [{ kind: "file", target: long(500) }] }],
    ["pin_status", { summary: "s", links: [{ kind: "file", target: "a", label: long(80) }] }],
    ["pin_status", { summary: "s", links: [{ kind: "file", target: "a", extra: true }] }],
    ["pin_decision", { summary: "s", options: Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, label: "L" })) }],
    ["pin_decision", { summary: "s", options: [{ id: long(20), label: "L" }] }],
    ["pin_decision", { summary: "s", options: [{ id: "a", label: long(60) }] }],
    ["pin_decision", { summary: "s", options: [{ id: "a", label: "L", description: long(160) }] }],
    ["pin_decision", { summary: "s", options: [{ id: "a" }] }],
    ["pin_decision", { summary: "s", options: [{ label: "L" }] }],
    ["pin_decision", { summary: "s", multiple: "yes", options: [opt, { id: "b", label: "B" }] }],
    ["pin_decision", { summary: "s", multiple: true, maxChoices: 1, options: [opt, { id: "b", label: "B" }] }],
    ["pin_decision", { summary: "s", multiple: true, maxChoices: 7, options: [opt, { id: "b", label: "B" }] }],
    ["pin_decision", { summary: "s", multiple: true, maxChoices: 2.5, options: [opt, { id: "b", label: "B" }] }],
    ["pin_decision", { summary: "s", badge: "urgent" }],
    ["pin_approval", { summary: "s", attachments: Array.from({ length: 6 }, () => ({ name: "n", type: "text", content: "c" })) }],
    ["pin_approval", { summary: "s", attachments: [{ name: long(80), type: "text", content: "c" }] }],
    ["pin_approval", { summary: "s", attachments: [{ name: "n", type: "video", content: "c" }] }],
    ["pin_approval", { summary: "s", attachments: [{ name: "n", type: "text", content: long(32000) }] }],
    ["pin_approval", { summary: "s", attachments: [{ type: "text", content: "c" }] }],
    ["pin_approval", { summary: "s", attachments: [{ name: "n", type: "text", content: "c", size: 1 }] }],
    ["pin_task", { summary: "s", command: long(2000) }],
    ["pin_task", { summary: "s", warning: long(160) }],
    ["pin_task", { summary: "s", paste: 1 }],
    ["pin_question", { summary: "s" }],
    ["pin_question", { summary: "s", source: {} }],
    ["pin_question", { summary: "s", source: { agent: long(200) } }],
    ["pin_question", { summary: "s", source: { agent: "w", name: long(60) } }],
    ["pin_question", { summary: "s", source: { agent: "w", transcript: long(500) } }],
    ["pin_question", { summary: "s", source: { agent: "w", extra: 1 } }],
    ["pin_update", { summary: "s" }],
    ["pin_update", { pin, bogus: 1 }],
    ["pin_update", { pin, summary: long(160) }],
    ["pin_update", { pin, badge: "urgent" }],
    ["pin_update", { pin, maxChoices: 1 }],
    ["pin_remove", {}],
    ["pin_remove", { pins: [] }],
    ["pin_remove", { pins: [5] }],
    ["pin_remove", { pins: [pin], reason: long(160) }],
    ["pin_remove", { pins: [pin], why: "x" }],
    ["board_read", { board: "x" }],
    ["board_take", { count: -1 }],
    ["board_take", { count: "1" }],
    ["board_take", { pins: "p1" }],
    ["board_take", { inline: "yes" }],
    ["board_take", { all: true }],
    ["board_claim", { board: 5 }],
    ["board_claim", { id: "b-1" }],
    ["board_transfer", {}],
    ["board_transfer", { agent: long(200) }],
    ["board_transfer", { agent: "x", board: "b-1" }],
  ];
  for (const [name, input] of cases) {
    const label = `${name} ${JSON.stringify(input).slice(0, 120)}`;
    expect(breach(schema(name), input), `the schema takes ${label}`).not.toBeNull();
    expect((await tool(s, "a", name, input))[1], `the tool takes ${label}`).toBe(true);
  }
  // and what the refused calls left is one board with one pin
  expect(await s.list()).toMatchObject([{ pins: 1 }]);
});
