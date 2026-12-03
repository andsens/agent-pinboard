import { type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { callTool, goJSON, instructions, type Store, toolDefinitions } from "./board/src/index";

/**
 * What every tool name starts with. Providers spell attached tools their own way (`mcp__paseo__pinboard_pin_task`
 * in Claude Code), and this part is in all of them, so the texts name the tools by it.
 */
export const PREFIX = "pinboard_";

/** The instructions for an agent, for `appendSystemPrompt`. */
export function rules(): string {
  return instructions(PREFIX);
}

/**
 * The twelve tools of the library as agent tools. Each calls the library with the ID of the calling agent and
 * answers with the result as JSON text and as structured content, as the tools of earlier versions did.
 */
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
