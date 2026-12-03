// The input schemas of the library, as Zod schemas for defineAgentTool: z.fromJSONSchema, checked against every
// tool definition by turning the Zod schema back into JSON Schema.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toolDefinitions } from "../server/board/src/index";
import { agentTools, PREFIX } from "../server/tools";

/**
 * A JSON Schema with the spellings z.toJSONSchema chooses where the library wrote another one that means the same:
 * no empty description, `anyOf` with null as a type list, and no bound at the largest safe integer.
 */
function normal(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(normal);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "$schema" || (key === "description" && value === "")) continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    out[key] = normal(value);
  }
  const any = out.anyOf as Record<string, unknown>[] | undefined;
  if (any?.length === 2 && any[1]?.type === "null" && typeof any[0]?.type === "string") {
    delete out.anyOf;
    Object.assign(out, any[0], { type: [any[0].type, "null"] });
  }
  return out;
}

describe("the input schemas", () => {
  const tools = agentTools(async () => Promise.reject(new Error("no store in this test")));

  it.each(toolDefinitions(PREFIX).map((t) => [t.name, t] as const))("%s comes back from Zod as it went in", (name, def) => {
    const tool = tools.find((t) => t.name === PREFIX + name)!;
    expect(tool.description).toBe(def.description);
    expect(normal(z.toJSONSchema(tool.input, { io: "input" }))).toEqual(normal(def.inputSchema));
  });

  it("keep the caps, the required fields and the closed objects", () => {
    const input = (name: string) => tools.find((t) => t.name === PREFIX + name)!.input;
    expect(input("pin_decision").safeParse({ summary: "x".repeat(161) }).success).toBe(false);
    expect(input("pin_decision").safeParse({ detail: "no summary" }).success).toBe(false);
    expect(input("pin_decision").safeParse({ summary: "ok", maxChoices: 7 }).success).toBe(false);
    expect(input("pin_decision").safeParse({ summary: "ok", badge: "urgent" }).success).toBe(false);
    expect(input("pin_question").safeParse({ summary: "ok" }).success).toBe(false);
    expect(input("pin_update").safeParse({ pin: "p1", maxChoices: null, badge: "" }).success).toBe(true);
    expect(input("pin_remove").safeParse({ pins: [] }).success).toBe(false);
    expect(input("board_take").safeParse({ count: 1.5 }).success).toBe(false);
    expect(input("board_read").safeParse({ extra: 1 }).success).toBe(false);
    expect(input("board_read").safeParse({}).success).toBe(true);
  });
});
