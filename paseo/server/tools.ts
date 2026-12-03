import { type AgentToolDefinition, defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { callTool, goJSON, instructions, type Store, toolDefinitions } from "./board/src/index";

/**
 * What every tool name starts with. Providers spell attached tools their own way (`mcp__paseo__pinboard_pin_task`
 * in Claude Code), and this part is in all of them, so the texts name the tools by it.
 */
export const PREFIX = "pinboard_";

/** The sentence of the library that speaks of an MCP server, and what it says here, where a plugin gives the tools. */
const SERVER_SENTENCE = "Whoever enabled this server wants it that way.";
const PLUGIN_SENTENCE = "Whoever enabled the Pinboard plugin wants it that way.";

/** The instructions for an agent, for `appendSystemPrompt`. */
export function rules(): string {
  const text = instructions(PREFIX);
  if (!text.includes(SERVER_SENTENCE)) throw new Error("the board instructions no longer carry the sentence the plugin rewords");
  return text.replace(SERVER_SENTENCE, PLUGIN_SENTENCE);
}

/**
 * The twelve tools of the library as agent tools. Each calls the library with the ID of the calling agent and
 * answers as the MCP server of the core did: the result as JSON text and as structured content.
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
