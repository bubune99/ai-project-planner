/*
 * The one call every lib/mcp register function makes: tool(name, description, shape, handler).
 *
 * The tool files depend on this, not on an MCP SDK. Two things supply it:
 * - app/mcp/route.ts adapts the SDK's McpServer (registerTool) to it for the MCP endpoint;
 * - lib/agents/tool-bridge.ts records the calls for the in-app agents.
 * So an SDK upgrade changes one adapter, not every tool file.
 */

import { z, type ZodRawShape } from "zod"

/** A tool's handler gets its arguments typed from the shape it was registered with. */
export type ToolHandler<S extends ZodRawShape = ZodRawShape> = (
  args: z.infer<z.ZodObject<S>>,
  extra?: unknown,
) => unknown | Promise<unknown>

export interface ToolRegistry {
  tool<S extends ZodRawShape>(name: string, description: string, shape: S, handler: ToolHandler<S>): void
}

/** What an SDK server must offer for toRegistry to adapt it (McpServer v2 does). */
export interface RegisterToolTarget {
  registerTool(
    name: string,
    config: { description?: string; inputSchema?: z.ZodObject<ZodRawShape>; annotations?: { readOnlyHint?: boolean } },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cb: (args: any) => any,
  ): unknown
}

/**
 * Tools marked read-only for the client, so a Claude page can refresh them without asking each time.
 * Only tools checked to write nothing at all belong here (risk.assert.ts checks each is classed as a read).
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "card_moves", "gate_changes", "gate_pictures", "gate_picture", "gate_status", "flow_frames", "list_awaiting_unlocks",
])

/** Adapts an MCP SDK v2 server to ToolRegistry. Handlers get the parsed args only, as before. */
export function toRegistry(server: RegisterToolTarget): ToolRegistry {
  return {
    tool(name, description, shape, handler) {
      const annotations = READ_ONLY_TOOLS.has(name) ? { annotations: { readOnlyHint: true } } : {}
      server.registerTool(name, { description, inputSchema: z.object(shape), ...annotations }, (args) => handler(args))
    },
  }
}
