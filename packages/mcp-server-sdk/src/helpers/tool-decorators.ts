/**
 * Tool Decorators
 *
 * This module provides decorator functions for wrapping MCP tool handlers
 * with cross-cutting concerns like error handling.
 */

import { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ZodRawShape, ZodType } from "zod";
import { ToolDefinition, ToolAnnotations, type AnyToolDefinition } from "../types/tool-definition.js";
import { createToolResultError } from "./tool-result.js";
import { UmbracoApiError } from "./api-call-helpers.js";
import { ToolValidationError } from "./tool-validation-error.js";
import { ConfirmationTimeoutError } from "./elicitation.js";
import { withInputSanitization } from "./input-sanitizer.js";
import { withDryRun } from "./dry-run.js";
import { withEmptyOutput } from "./empty-output.js";
import { withCursorPagination, type CursorPaginatedArgs } from "./cursor-pagination.js";
import { withTelemetry } from "../telemetry/with-telemetry.js";
import { toJsonSchema } from "./strict-json-schema-tools.js";
import type { ToolCallbackFn } from "./tool-call-params.js";

// Re-export everything from split modules for convenience
export {
  createToolResult,
  createToolResultError,
} from "./tool-result.js";

export { ToolValidationError, type ValidationErrorDetails } from "./tool-validation-error.js";

export {
  CAPTURE_RAW_HTTP_RESPONSE,
  processVoidResponse,
  executeVoidApiCall,
  executeGetApiCall,
  executeGetItemsApiCall,
  executeVoidApiCallWithOptions,
  UmbracoApiError,
  configureApiClient,
  getApiClient,
  type ApiCallOptions,
  type VoidApiCallOptions,
  type ApiCallFn,
  type ClientProvider,
} from "./api-call-helpers.js";

/** An HTTP error from the fetch clients, which attach the failed response. */
type ErrorWithResponse = Error & { response?: { status?: number; data?: unknown } };

/**
 * Logs a failed tool call to stderr. Umbraco error bodies (`problemDetails`,
 * `response.data`, and the `detail` used as the error message) can echo
 * submitted values such as names and emails, and MCP clients capture a stdio
 * server's stderr in their own log files, so API errors log only the tool name
 * and status by default. The full error is logged when
 * `UMBRACO_MCP_LOG_ERROR_BODIES=true`.
 */
function logToolError(toolName: string, error: unknown): void {
  if (typeof process !== "undefined" && process.env?.UMBRACO_MCP_LOG_ERROR_BODIES === "true") {
    console.error(`Error in tool ${toolName}:`, error);
    return;
  }
  const status =
    error instanceof UmbracoApiError
      ? error.problemDetails.status
      : (error as ErrorWithResponse | undefined)?.response?.status;
  if (error instanceof UmbracoApiError || status !== undefined) {
    console.error(`Error in tool ${toolName}: ${(error as Error).name}${status !== undefined ? ` (HTTP ${status})` : ""}`);
  } else {
    console.error(`Error in tool ${toolName}:`, error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  }
}

/**
 * Fails fast at registration when a tool schema cannot be converted to JSON
 * Schema (e.g. `z.date()`). Without this, the throw happens inside the
 * `tools/list` handler and breaks the listing for every tool, not just the
 * offending one (#417). Uses the same conversion as `tools/list`.
 *
 * Lives in `withErrorHandling` (not only `withStandardDecorators`) because
 * it is the one wrapper every decorated tool passes through, including tools
 * that call it directly. Tools registered without the SDK decorators are not
 * checked here; `useDraft202012ToolSchemas` leaves such a tool out of
 * `tools/list` instead of failing the whole listing.
 */
function assertSchemasConvertible(tool: AnyToolDefinition): void {
  for (const [kind, schema, io] of [
    ["inputSchema", tool.inputSchema, "input"],
    ["outputSchema", tool.outputSchema, "output"],
  ] as const) {
    if (!schema) continue;
    try {
      toJsonSchema(schema, io);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Find the failing top-level field: a raw shape is a plain
      // { key: ZodType } object; a z.object keeps its shape on _zod.def.
      const zod = (schema as { _zod?: { def?: { shape?: Record<string, unknown> } } })._zod;
      const shape = zod ? zod.def?.shape : (schema as Record<string, unknown>);
      let field = "";
      if (shape) {
        for (const [key, value] of Object.entries(shape)) {
          try {
            toJsonSchema({ [key]: value }, io);
          } catch {
            field = ` (field "${key}")`;
            break;
          }
        }
      }
      throw new Error(`Tool "${tool.name}": ${kind}${field} cannot be converted to JSON Schema: ${message}`, { cause: error });
    }
  }
}

/**
 * Wraps a tool handler with standardized error handling.
 * Catches all errors and converts them to MCP tool error results.
 *
 * Error handling priority:
 * 1. ToolValidationError - Business logic validation errors with context
 * 2. UmbracoApiError - API errors with ProblemDetails (from helpers)
 * 3. HTTP errors - Network/transport errors with response data attached
 * 4. Standard errors - JavaScript errors with message
 * 5. Unknown errors - Anything else
 */
export function withErrorHandling<Args extends undefined | ZodRawShape, OutputArgs extends undefined | ZodRawShape | ZodType = undefined>(
  tool: ToolDefinition<Args, OutputArgs>
): ToolDefinition<Args, OutputArgs> {
  assertSchemasConvertible(tool);
  const originalHandler = tool.handler;

  return {
    ...tool,
    handler: (async (...params: unknown[]) => {
      try {
        // Forward exactly what was received: the MCP SDK calls a tool
        // callback as `(args, extra)` when it declares an `inputSchema` and
        // as `(extra)` when it doesn't. This is the outermost decorator, so
        // it's the one that receives that call directly — hard-coding two
        // named params here silently turned a no-schema tool's `(extra)`
        // call into a `(extra, undefined)` call for every decorator inside,
        // dropping `context` (and with it `mcp.session.id` and the
        // request-scoped telemetry carrier) for exactly the tools that
        // declare no input.
        return await (originalHandler as ToolCallbackFn)(...params);
      } catch (error) {
        logToolError(tool.name, error);

        let errorResult;

        // ToolValidationError - business logic validation errors with context
        if (error instanceof ToolValidationError) {
          errorResult = createToolResultError(error.toProblemDetails());
        }
        // UmbracoApiError - thrown by helpers with ProblemDetails
        else if (error instanceof UmbracoApiError) {
          errorResult = createToolResultError(error.problemDetails);
        }
        // Unanswered confirmation prompt - not a server fault, nothing was changed
        else if (error instanceof ConfirmationTimeoutError) {
          errorResult = createToolResultError({
            type: "Error",
            title: error.name,
            detail: error.message,
            status: 408
          });
        }
        // HTTP error with response data attached (network succeeded but got error response)
        else if (error instanceof Error && (error as ErrorWithResponse).response?.data) {
          errorResult = createToolResultError((error as ErrorWithResponse).response!.data);
        }
        // Standard Error - convert to ProblemDetails format
        else if (error instanceof Error) {
          errorResult = createToolResultError({
            type: "Error",
            title: error.name || "Error",
            detail: error.message,
            status: 500
          });
        }
        // Unknown error type - convert to ProblemDetails format
        else {
          errorResult = createToolResultError({
            type: "Error",
            title: "Unknown Error",
            detail: String(error),
            status: 500
          });
        }

        return errorResult;
      }
    }) as ToolCallback<Args>,
  };
}

/**
 * Hook type for custom pre-execution checks (e.g., version checking).
 * Return undefined to allow execution, or return an error result to block.
 */
export type PreExecutionHook = () => {
  blocked: boolean;
  message?: string;
  clearAfterUse?: () => void;
} | undefined;

// Store for custom pre-execution hooks
let preExecutionHook: PreExecutionHook | null = null;

/**
 * Configures a pre-execution hook that runs before each tool execution.
 * Use this for custom checks like version validation.
 *
 * @param hook - Function that returns blocking info, or undefined to allow
 *
 * @example
 * ```typescript
 * configurePreExecutionHook(() => {
 *   if (isVersionMismatch()) {
 *     return {
 *       blocked: true,
 *       message: "Version mismatch detected",
 *       clearAfterUse: () => clearVersionWarning()
 *     };
 *   }
 *   return undefined;
 * });
 * ```
 */
export function configurePreExecutionHook(hook: PreExecutionHook): void {
  preExecutionHook = hook;
}

/**
 * Wraps a tool handler with pre-execution checks.
 * Uses the configured pre-execution hook to potentially block execution.
 */
export function withPreExecutionCheck<Args extends undefined | ZodRawShape, OutputArgs extends undefined | ZodRawShape | ZodType = undefined>(
  tool: ToolDefinition<Args, OutputArgs>
): ToolDefinition<Args, OutputArgs> {
  const originalHandler = tool.handler;

  return {
    ...tool,
    handler: (async (...params: unknown[]) => {
      // Check if there's a pre-execution hook and if it blocks
      if (preExecutionHook) {
        const result = preExecutionHook();
        if (result?.blocked) {
          // Clear after showing the message
          if (result.clearAfterUse) {
            result.clearAfterUse();
          }
          return {
            content: [{
              type: "text" as const,
              text: `${result.message ?? "Execution blocked"}\n\n⚠️ Tool execution paused.\n\nIf you understand the risks and want to proceed anyway, please retry your request.`,
            }],
            isError: true,
          };
        }
      }

      // Forward the SDK's own call shape unchanged — this decorator doesn't
      // read args/context itself, and hard-destructuring `(args, context)`
      // would silently drop `context` for a schema-less tool (see
      // helpers/tool-call-params.ts).
      return await (originalHandler as ToolCallbackFn)(...params);
    }) as ToolCallback<Args>,
  };
}

/**
 * Composes multiple decorator functions together.
 * Decorators are applied from right to left (last decorator applied first).
 *
 * @example
 * compose(withErrorHandling, withPreExecutionCheck)(myTool)
 * // Equivalent to: withErrorHandling(withPreExecutionCheck(myTool))
 */
export function compose<Args extends undefined | ZodRawShape, OutputArgs extends undefined | ZodRawShape | ZodType = undefined>(
  ...decorators: Array<(tool: ToolDefinition<Args, OutputArgs>) => ToolDefinition<Args, OutputArgs>>
): (tool: ToolDefinition<Args, OutputArgs>) => ToolDefinition<Args, OutputArgs> {
  return (tool: ToolDefinition<Args, OutputArgs>) =>
    decorators.reduceRight((decorated, decorator) => decorator(decorated), tool);
}

/**
 * Creates annotations for a tool, ensuring openWorldHint is always true.
 * Tools should explicitly define their annotations with only true values (readOnlyHint, destructiveHint, idempotentHint).
 * This function ensures openWorldHint is set to true and provides defaults for missing values.
 *
 * @param tool - The tool definition
 * @returns Complete annotations object with defaults applied
 */
export function createToolAnnotations(tool: AnyToolDefinition): ToolAnnotations {
  // Tool annotations only contain explicit true values
  const toolAnnotations = tool.annotations || {};

  return {
    readOnlyHint: toolAnnotations.readOnlyHint ?? false,  // Default to false if not specified
    destructiveHint: toolAnnotations.destructiveHint ?? false,  // Default to false if not specified
    idempotentHint: toolAnnotations.idempotentHint ?? false,  // Default to false if not specified
    openWorldHint: true,  // Always true - all tools interact with external API
    ...(toolAnnotations.title && { title: toolAnnotations.title }),  // Include title if provided
  };
}

/**
 * Standard decorator composition for all tools.
 * Applies: withErrorHandling → withTelemetry → withCursorPagination → withInputSanitization → withDryRun → withPreExecutionCheck → withEmptyOutput → handler
 *
 * Cursor pagination is applied after the inner decorators but before error handling,
 * so cursor decode errors are caught. Only affects tools with skip/take in their
 * inputSchema — all others pass through unchanged.
 *
 * The return type reflects the schema transformation: tools with skip/take get
 * CursorPaginatedArgs (skip/take replaced with optional cursor).
 *
 * @example
 * export default withStandardDecorators(myTool);
 */
export function withStandardDecorators<Args extends undefined | ZodRawShape, OutputArgs extends undefined | ZodRawShape | ZodType = undefined>(
  tool: ToolDefinition<Args, OutputArgs>
): ToolDefinition<CursorPaginatedArgs<Args>, OutputArgs> {
  // Applied in steps rather than a single compose() because
  // withCursorPagination changes the type signature (skip/take → cursor),
  // which compose() can't express since it requires uniform types throughout.
  //
  // Execution order (innermost → outermost):
  //   1. emptyOutput → 2. preExecutionCheck → 3. dryRun → 4. inputSanitization
  //   → 5. cursorPagination → 6. telemetry → 7. errorHandling
  //
  // withEmptyOutput wraps the handler directly, so it only touches the
  // handler's own result (never a dry-run preview or a blocked-call error),
  // and only for a tool whose outputSchema is empty.
  //
  // Telemetry sits directly inside error handling on purpose: withErrorHandling
  // converts thrown errors into tool results, so telemetry placed outside it
  // would record every failure as a success. Inside, failures arrive as
  // exceptions and get classified. It also stays outside withDryRun, so a
  // dry-run call is still counted — tagged as one rather than dropped.
  const decorated = compose<Args, OutputArgs>(withInputSanitization, withDryRun, withPreExecutionCheck, withEmptyOutput)(tool);
  const paginated = withCursorPagination(decorated);
  const instrumented = withTelemetry(paginated);
  return withErrorHandling(instrumented);
}
