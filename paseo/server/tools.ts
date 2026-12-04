import { type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { callTool, goJSON, instructions, type Store, toolDefinitions } from "./board/src/index";

export const PREFIX = "pinboard_";

export function rules(): string {
  return instructions(PREFIX);
}

export function agentTools(store: () => Promise<Store>): AgentToolDefinition[] {
  return toolDefinitions(PREFIX).map((tool) =>
    defineAgentTool({
      name: PREFIX + tool.name,
      description: tool.description,
      input: z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]),
      async execute(input, { agent }) {
        const { result, isError } = await callTool(await store(), tool.name, agent.id, input);
        return { text: goJSON(result), structuredContent: result, ...(isError ? { isError } : {}) };
      },
    }),
  );
}
