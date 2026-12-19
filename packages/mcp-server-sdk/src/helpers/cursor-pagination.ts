/**
 * Cursor-Based Pagination
 *
 * Transforms tools with skip/take pagination into cursor-based pagination.
 * Applied as a decorator at tool registration time — the LLM sees an opaque
 * cursor parameter instead of skip/take.
 *
 * The Umbraco API still uses skip/take internally; this module wraps it
 * transparently.
 */

import { z, type ZodRawShape, type ZodType } from "zod";
import type { ToolDefinition } from "../types/tool-definition.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createToolResultError } from "./tool-result.js";
import type { ToolCallbackFn } from "./tool-call-params.js";

/** The zod v4 `_def` fields this module reads. Internal to zod, so every field is optional. */
interface ZodDefLike {
  type?: string;
  innerType?: unknown;
  defaultValue?: unknown;
}

function zodDefOf(schema: unknown): ZodDefLike | undefined {
  return (schema as { _def?: ZodDefLike } | null | undefined)?._def;
}


// ============================================================================
// Cursor State
// ============================================================================

/** Internal cursor state — encoded as base64url JSON. */
interface CursorState {
  /** skip value */
  s: number;
  /** take value */
  t: number;
}

/** Default page size when no tool-specific override is set. */
const DEFAULT_PAGE_SIZE = 50;

// ============================================================================
// Missing-`total` Warnings
// ============================================================================
//
// `computeNextCursor` needs a numeric `total` to know whether another page
// exists. When a tool's response has `items` but no `total` (e.g. because
// `pickFields`/`omitFields` trimmed it out at runtime, or a non-CMS API never
// had one), pagination silently stops working — no error, no nextCursor,
// nothing an LLM client can act on. These warnings turn that into something
// visible:
//
// - The registration-time check only catches a genuinely misdeclared
//   `outputSchema` — e.g. a hand-shaped schema that never included `total`,
//   or one narrowed to match output that's already trimmed elsewhere. It
//   never sees `pickFields`/`omitFields`, which run at call time inside
//   `executeGetApiCall` and never touch `tool.outputSchema`.
// - The call-time check is what actually catches the trimming case: it
//   inspects the live response, so a schema that correctly declares `total`
//   but has it stripped by `pickFields`/`omitFields` at runtime is caught here.
//
// Both are deduped per tool name so a hot tool doesn't spam the log on every
// request.

/** Tool names already warned about a missing `total` in their outputSchema. */
const registrationWarned = new Set<string>();
/** Tool names already warned about a missing `total` in a live response. */
const callWarned = new Set<string>();

/**
 * Unwraps optional/nullable/default wrappers to find the innermost Zod type,
 * then checks whether it matches the given zod v4 `_def.type` discriminator.
 */
function isZodTypeOf(schema: unknown, typeName: string): boolean {
  let def = zodDefOf(schema);
  while (def) {
    if (def.type === typeName) return true;
    if (!def.innerType) return false;
    def = zodDefOf(def.innerType);
  }
  return false;
}

/** Extracts the raw field shape from an outputSchema, whether it's a ZodObject or a plain ZodRawShape. */
function extractOutputShape(
  outputSchema: ZodRawShape | ZodType | undefined
): ZodRawShape | undefined {
  if (!outputSchema || typeof outputSchema !== "object") return undefined;
  if ("_def" in outputSchema) {
    const zodObj = outputSchema as z.ZodObject<ZodRawShape>;
    return typeof zodObj.shape === "object" ? zodObj.shape : undefined;
  }
  return outputSchema as ZodRawShape;
}

/**
 * Warns once per tool name when a paginated tool's outputSchema declares an
 * `items` array but no numeric `total` — i.e. the schema itself is genuinely
 * misdeclared (hand-shaped and never included `total`, or narrowed to match
 * output that's already trimmed elsewhere). This does NOT catch
 * `pickFields`/`omitFields` trimming — that happens at runtime and never
 * touches `tool.outputSchema`; it's caught by `warnIfResponseMissingTotal`
 * (the call-time check) instead.
 *
 * Wrapped in try/catch because this walks undocumented zod internals
 * (`_def.type`, `_def.innerType`, `.shape`) that could shift under a minor
 * zod bump — a diagnostic-only check must never be able to crash tool
 * registration.
 */
function warnIfOutputSchemaMissingTotal(
  toolName: string,
  outputSchema: ZodRawShape | ZodType | undefined
): void {
  try {
    const shape = extractOutputShape(outputSchema);
    if (!shape) return;

    const hasItemsArray = isZodTypeOf(shape.items, "array");
    const hasTotalNumber = isZodTypeOf(shape.total, "number");

    if (hasItemsArray && !hasTotalNumber) {
      if (registrationWarned.has(toolName)) return;
      registrationWarned.add(toolName);
      console.error(
        `[cursor-pagination] Tool "${toolName}" declares an "items" array in its outputSchema but no numeric "total" field. ` +
          `Cursor pagination relies on "total" to compute nextCursor — without it, this tool will never advertise a next page.`
      );
    }
  } catch (err) {
    console.error(
      `[cursor-pagination] introspection failed for tool "${toolName}": ${err}`
    );
  }
}

/**
 * Warns once per tool name when a paginated tool's live response has `items`
 * but no numeric `total` on structuredContent — pagination is silently
 * disabled for this call (no nextCursor is produced).
 */
function warnIfResponseMissingTotal(toolName: string): void {
  if (callWarned.has(toolName)) return;
  callWarned.add(toolName);
  console.error(
    `[cursor-pagination] Tool "${toolName}" returned "items" without a numeric "total" in structuredContent. ` +
      `Pagination is silently disabled for this tool — no nextCursor will be produced, even though its outputSchema advertises one.`
  );
}

// ============================================================================
// Cursor Encoding/Decoding
// ============================================================================

/**
 * Encodes pagination state into an opaque cursor string.
 * Uses base64url to avoid characters that confuse LLMs (+, /, =).
 */
export function encodeCursor(state: CursorState): string {
  return Buffer.from(JSON.stringify(state)).toString("base64url");
}

/**
 * Decodes an opaque cursor string back into pagination state.
 * Throws on invalid input.
 */
export function decodeCursor(cursor: string): CursorState {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf-8");
    const parsed = JSON.parse(json);

    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.s !== "number" ||
      typeof parsed.t !== "number" ||
      parsed.s < 0 ||
      parsed.t < 1
    ) {
      throw new Error("Invalid cursor structure");
    }

    return { s: parsed.s, t: parsed.t };
  } catch {
    throw new Error(
      "Invalid pagination cursor. Use the nextCursor value from a previous response."
    );
  }
}

/**
 * Computes the nextCursor for the response, or null if this is the last page.
 */
export function computeNextCursor(
  skip: number,
  take: number,
  total: number,
  itemsReturned: number
): string | null {
  const nextSkip = skip + itemsReturned;
  if (nextSkip >= total || itemsReturned === 0) return null;
  return encodeCursor({ s: nextSkip, t: take });
}

// ============================================================================
// Schema Helpers
// ============================================================================

/**
 * Extracts the default value from a Zod schema, if one is defined.
 * Handles chained schemas (e.g., z.coerce.number().default(100)).
 */
function extractZodDefault(schema: unknown): number | undefined {
  const def = zodDefOf(schema);
  if (!def) return undefined;

  // Check for defaultValue (function or direct value)
  if (def.defaultValue !== undefined) {
    const val =
      typeof def.defaultValue === "function"
        ? def.defaultValue()
        : def.defaultValue;
    if (typeof val === "number") return val;
  }

  // Walk inner types (ZodOptional wraps ZodDefault, etc.)
  if (def.innerType) {
    return extractZodDefault(def.innerType);
  }

  return undefined;
}

// ============================================================================
// Decorator Options
// ============================================================================

export interface CursorPaginationOptions {
  /** Default page size for tools without an explicit pageSize (default: 50) */
  defaultPageSize?: number;
}

/**
 * Conditional type that reflects the schema transformation.
 * If Args has both `skip` and `take`, replaces them with optional `cursor`.
 * Otherwise returns Args unchanged.
 */
export type CursorPaginatedArgs<Args> = Args extends { skip: unknown; take: unknown }
  ? Omit<Args, "skip" | "take"> & { cursor?: z.ZodOptional<z.ZodString> }
  : Args;

// ============================================================================
// Decorator
// ============================================================================

/**
 * Transforms a paginated tool's input/output for cursor-based pagination.
 *
 * - **Detection**: Only transforms tools whose inputSchema has both `skip` and `take`
 * - **Input**: Removes `skip`/`take`, adds optional `cursor` string
 * - **Handler**: Decodes cursor → skip/take, injects into args, calls original handler
 * - **Response**: Adds `nextCursor` to structuredContent and content fallback
 * - **Output schema**: Adds `nextCursor` field
 *
 * Pass-through for tools without skip/take — returns them unchanged.
 *
 * @param tool - The tool definition to transform
 * @param options - Optional configuration
 * @returns Transformed tool definition (or original if not paginated)
 */
export function withCursorPagination<
  Args extends undefined | ZodRawShape,
  OutputArgs extends undefined | ZodRawShape | ZodType = undefined,
>(
  tool: ToolDefinition<Args, OutputArgs>,
  options?: CursorPaginationOptions
): ToolDefinition<CursorPaginatedArgs<Args>, OutputArgs> {
  // Detection: only apply if inputSchema has both skip and take
  if (
    !tool.inputSchema ||
    !("skip" in tool.inputSchema) ||
    !("take" in tool.inputSchema)
  ) {
    return tool as ToolDefinition<CursorPaginatedArgs<Args>, OutputArgs>;
  }

  // Registration-time check: catches a genuinely misdeclared outputSchema
  // (never had `total`, or narrowed to already-trimmed output) before any
  // request is ever made. Response trimming itself (pickFields/omitFields)
  // is a runtime concern caught by the call-time check further down.
  warnIfOutputSchemaMissingTotal(tool.name, tool.outputSchema);

  const defaultPageSize = options?.defaultPageSize ?? DEFAULT_PAGE_SIZE;

  // Read the tool's explicit pageSize or extract from zod schema or fall back to default
  const toolPageSize =
    (tool as { pageSize?: number }).pageSize ??
    extractZodDefault(tool.inputSchema.take as ZodType) ??
    defaultPageSize;

  // Build new input schema: remove skip/take, add cursor
  const { skip: _skip, take: _take, ...restInput } = tool.inputSchema;
  const newInputSchema: ZodRawShape = {
    ...restInput,
    cursor: z
      .string()
      .optional()
      .describe(
        "Pagination cursor from a previous response's nextCursor field. Omit for the first page."
      ),
  };

  // Build new output schema: add nextCursor
  const nextCursorSchema = z
    .string()
    .nullish()
    .describe(
      "Cursor for the next page. Pass as the cursor parameter to fetch more results. Absent when on the last page."
    );

  let newOutputSchema: ZodRawShape | ZodType | undefined = tool.outputSchema;
  if (tool.outputSchema && typeof tool.outputSchema === "object") {
    if ("_def" in tool.outputSchema) {
      // It's a ZodType (e.g. z.object({...})) — extend it
      const zodObj = tool.outputSchema as z.ZodObject<ZodRawShape>;
      if (typeof zodObj.extend === "function") {
        newOutputSchema = zodObj.extend({ nextCursor: nextCursorSchema });
      }
    } else {
      // It's a ZodRawShape (plain object), add nextCursor field
      newOutputSchema = {
        ...(tool.outputSchema as ZodRawShape),
        nextCursor: nextCursorSchema,
      };
    }
  }

  return {
    ...tool,
    inputSchema: newInputSchema,
    outputSchema: newOutputSchema,
    handler: (async (args: Record<string, unknown>, extra: unknown) => {
      // Decode cursor or use defaults
      const { cursor, ...restArgs } = args;
      let skipVal = 0;
      let takeVal = toolPageSize;

      if (cursor) {
        try {
          const state = decodeCursor(cursor as string);
          skipVal = state.s;
          takeVal = state.t;
        } catch (err) {
          return createToolResultError({
            type: "Error",
            title: "Invalid Cursor",
            status: 400,
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Call original handler with skip/take injected
      const result = (await (tool.handler as ToolCallbackFn)(
        { ...restArgs, skip: skipVal, take: takeVal },
        extra
      )) as CallToolResult;

      // Add nextCursor to structuredContent
      if (
        result.structuredContent &&
        typeof result.structuredContent === "object"
      ) {
        const sc = result.structuredContent as Record<string, unknown>;
        const total = sc.total;
        const items = sc.items;
        if (Array.isArray(items)) {
          if (typeof total === "number") {
            const nextCursor = computeNextCursor(
              skipVal,
              takeVal,
              total,
              items.length
            );
            result.structuredContent = {
              ...sc,
              nextCursor: nextCursor ?? undefined,
            };
          } else {
            // No numeric `total` to compute a next page from — warn instead of
            // silently leaving nextCursor unset.
            warnIfResponseMissingTotal(tool.name);
          }
        }
      }

      // Also update the text content fallback if present
      const first = result.content?.[0];
      if (first?.type === "text" && first.text) {
        try {
          const parsed = JSON.parse(first.text);
          if (parsed && typeof parsed === "object" && typeof parsed.total === "number") {
            const nextCursor = computeNextCursor(
              skipVal,
              takeVal,
              parsed.total,
              parsed.items?.length ?? 0
            );
            if (nextCursor) {
              parsed.nextCursor = nextCursor;
            }
            first.text = JSON.stringify(parsed);
          }
        } catch {
          /* ignore non-JSON content */
        }
      }

      return result;
    }),
  } as ToolDefinition<CursorPaginatedArgs<Args>, OutputArgs>;
}
