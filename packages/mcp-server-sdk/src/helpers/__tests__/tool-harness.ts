/**
 * Typed helpers for the SDK's own tool and decorator tests.
 *
 * Tests build throwaway tools (often with a `jest.fn()` handler or a schema
 * the test wants to break) and call their handlers the way the MCP SDK does.
 * These helpers keep the casts that needs in one place, so the tests
 * themselves don't reach for `as any`.
 *
 * Not exported from the package; `@umbraco-cms/mcp-server-sdk/testing` has the
 * public helpers for consumers.
 */

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AnyToolDefinition } from "../../types/tool-definition.js";
import type { ToolCallbackFn } from "../tool-call-params.js";
import { createMockRequestHandlerExtra } from "../../testing/mock-handler.js";

/** Fields for {@link testTool}: any `ToolDefinition` field, with a handler of any shape (e.g. `jest.fn()`). */
export type TestToolFields = Partial<Omit<AnyToolDefinition, "handler">> & { handler?: unknown } & Record<string, unknown>;

/**
 * Builds a tool for a test. `name`, `description`, `slices` and `handler`
 * default to placeholders; pass only what the test is about.
 */
export function testTool(fields: TestToolFields = {}): AnyToolDefinition {
  return {
    name: "t",
    description: "",
    slices: [],
    handler: async () => ({ content: [] }),
    ...fields,
  } as AnyToolDefinition;
}

/**
 * Calls a handler the way the MCP SDK calls a tool that declares an
 * inputSchema: `handler(args, extra)`.
 */
export async function callTool(
  tool: { handler: unknown },
  args: unknown = {},
  extra: unknown = createMockRequestHandlerExtra(),
): Promise<CallToolResult> {
  return (await (tool.handler as ToolCallbackFn)(args, extra)) as CallToolResult;
}

/**
 * Calls a handler as `handler(args, extra)` without awaiting it, for tests
 * that expect a synchronous throw (`expect(() => ...).toThrow()`). `extra`
 * defaults to `{}`.
 */
export function callToolSync(tool: { handler: unknown }, args: unknown, extra: unknown = {}): unknown {
  return (tool.handler as ToolCallbackFn)(args, extra);
}

/**
 * Calls a handler the way the MCP SDK calls a tool with no inputSchema: one
 * argument, `handler(extra)`.
 */
export async function callToolWithoutInput(
  tool: { handler: unknown },
  extra: unknown = createMockRequestHandlerExtra(),
): Promise<CallToolResult> {
  return (await (tool.handler as ToolCallbackFn)(extra)) as CallToolResult;
}

/** The text of a result's first content item, or `""` when it isn't text. */
export function firstText(result: CallToolResult): string {
  const first = result.content?.[0];
  return first?.type === "text" ? first.text : "";
}

/**
 * A result's `structuredContent`, typed as the shape the test expects.
 * Defaults to a loose record for simple top-level assertions.
 */
export function structuredOf<T = Record<string, unknown>>(result: CallToolResult): T {
  return result.structuredContent as T;
}

/** The first argument a `jest.fn()` handler received on its `n`th call (0-based). */
export function handlerArgs<T = Record<string, unknown>>(handler: { mock: { calls: unknown[][] } }, n = 0): T {
  return handler.mock.calls[n][0] as T;
}

/** Treats a partial fake (e.g. `{ elicitInput: jest.fn() }`) as the MCP `Server` the code under test expects. */
export function fakeServer(fake: object): Server {
  return fake as unknown as Server;
}
