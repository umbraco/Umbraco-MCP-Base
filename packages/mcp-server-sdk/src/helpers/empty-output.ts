/**
 * Empty Output Schema
 *
 * Lets a tool whose Umbraco endpoint returns no body (DELETE, or a PUT/POST
 * with no response) declare an `outputSchema`.
 *
 * `executeVoidApiCall` returns a result with no `structuredContent`, and the
 * MCP SDK rejects a successful result without `structuredContent` once a tool
 * declares an `outputSchema`. A tool declares `outputSchema: emptyOutputShape`
 * and keeps calling `executeVoidApiCall`; `withEmptyOutput` (part of
 * `withStandardDecorators`) then sets `structuredContent: {}` on success.
 *
 * Only tools whose `outputSchema` is empty are touched, so `content` is
 * unchanged (`""`, not `"{}"`) and tools without an `outputSchema` keep
 * returning exactly what they did before.
 */

import { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, ZodRawShape, ZodType } from "zod";
import { ToolDefinition } from "../types/tool-definition.js";
import type { ToolCallbackFn } from "./tool-call-params.js";

/** Output schema for a tool that returns nothing: `{}`. */
export const emptyOutputSchema = z.object({});

/**
 * Raw output shape for a tool that returns nothing. Declare it as the tool's
 * `outputSchema` so `umbraco-mcp-generate-types` emits an empty object type
 * instead of `unknown`.
 */
export const emptyOutputShape = emptyOutputSchema.shape;
export type EmptyOutputShape = typeof emptyOutputShape;

/**
 * True when `schema` describes an empty object: an empty raw shape (`{}`) or
 * a `z.object({})`. Internal: not exported from the package barrels.
 */
export function isEmptyOutputSchema(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null) return false;
  const zod = (schema as { _zod?: { def?: { type?: string; shape?: Record<string, unknown> } } })._zod;
  if (zod) {
    return zod.def?.type === "object" && Object.keys(zod.def.shape ?? {}).length === 0;
  }
  return Object.getPrototypeOf(schema) === Object.prototype && Object.keys(schema).length === 0;
}

type MaybeResult = { isError?: boolean; structuredContent?: unknown } | undefined;

/**
 * Sets `structuredContent: {}` on a successful result that has none, for a
 * tool whose `outputSchema` is empty (see `emptyOutputShape`). Error results,
 * results that already carry `structuredContent` (including an explicit
 * `null`, which the handler chose), and every other tool pass through
 * unchanged.
 *
 * `withStandardDecorators` applies it. A server that composes its own
 * decorator stack must add it too, or void tools declaring `emptyOutputShape`
 * fail MCP output validation.
 */
export function withEmptyOutput<
  Args extends undefined | ZodRawShape,
  OutputArgs extends undefined | ZodRawShape | ZodType = undefined
>(
  tool: ToolDefinition<Args, OutputArgs>
): ToolDefinition<Args, OutputArgs> {
  if (!isEmptyOutputSchema(tool.outputSchema)) return tool;
  const originalHandler = tool.handler;

  return {
    ...tool,
    handler: (async (...params: unknown[]) => {
      const result = (await (originalHandler as ToolCallbackFn)(...params)) as MaybeResult;
      if (!result || result.isError || result.structuredContent !== undefined) return result;
      return { ...result, structuredContent: {} };
    }) as ToolCallback<Args>,
  };
}
