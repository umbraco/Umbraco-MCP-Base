/**
 * Typed helpers for hosted-mcp's server tests.
 *
 * Tests build throwaway tools and call their handlers the way the MCP SDK
 * does. These helpers keep the casts that needs in one place, so the tests
 * themselves don't reach for `as any`. Not exported from the package.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolCollectionExport } from "@umbraco-cms/mcp-server-sdk";

/** A tool of any input/output schema: the element type a collection's `tools()` returns. */
export type TestTool = ReturnType<ToolCollectionExport["tools"]>[number];

type AnyCallback = (...params: unknown[]) => unknown;

/** Calls a handler the way the MCP SDK calls a tool with an inputSchema: `handler(args, extra)`. */
export async function callTool(
  tool: { handler: unknown },
  args: unknown = {},
  extra: unknown = {},
): Promise<CallToolResult> {
  return (await (tool.handler as AnyCallback)(args, extra)) as CallToolResult;
}

/** Calls a handler the way the MCP SDK calls a tool with no inputSchema: `handler(extra)`. */
export async function callToolWithoutInput(tool: { handler: unknown }, extra: unknown = {}): Promise<CallToolResult> {
  return (await (tool.handler as AnyCallback)(extra)) as CallToolResult;
}

/** The text of a result's first content item, or `""` when it isn't text. */
export function firstText(result: CallToolResult): string {
  const first = result.content?.[0];
  return first?.type === "text" ? first.text : "";
}
