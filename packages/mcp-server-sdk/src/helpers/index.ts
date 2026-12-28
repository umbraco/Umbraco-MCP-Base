/**
 * MCP Toolkit Helpers
 *
 * This module exports all helper functions for building MCP tools.
 */

// Tool decorators and error handling
export {
  withErrorHandling,
  withPreExecutionCheck,
  compose,
  createToolAnnotations,
  withStandardDecorators,
  configurePreExecutionHook,
  type PreExecutionHook,
} from "./tool-decorators.js";

// API call helpers
export {
  UmbracoApiError,
  toProblemDetails,
  CAPTURE_RAW_HTTP_RESPONSE,
  processVoidResponse,
  executeVoidApiCall,
  executeGetApiCall,
  executeGetItemsApiCall,
  executeVoidApiCallWithOptions,
  configureApiClient,
  getApiClient,
  type ApiCallFn,
  type ApiCallOptions,
  type VoidApiCallOptions,
  type ClientProvider,
} from "./api-call-helpers.js";

// Media type id resolution (replaces the fresh-install-only *_MEDIA_TYPE_ID constants)
export {
  resolveMediaTypeId,
  clearMediaTypeIdCache,
  type ResolveMediaTypeIdOptions,
  type MediaTypeResolverClient,
} from "./resolve-media-type-id.js";

// Tool result helpers
export {
  configureToolResultMode,
  createToolResult,
  createToolResultError,
} from "./tool-result.js";

// Validation error
export {
  ToolValidationError,
  type ValidationErrorDetails,
} from "./tool-validation-error.js";

// Problem details type
export { type ProblemDetails } from "./problem-details.js";

// Input sanitization
export {
  rejectControlCharacters,
  rejectPathTraversal,
  rejectEmbeddedQueryParams,
  rejectPreEncodedStrings,
  sanitizeStringInput,
  validateUUID,
  withInputSanitization,
  RAW_FIELD_MARKER,
  type SanitizeStringOptions,
} from "./input-sanitizer.js";

// Response trimming
export {
  trimArrayResponse,
  summarizeDeepResponse,
  estimateTokenSize,
  pickFields,
  omitFields,
  type TrimArrayOptions,
  type SummarizeDeepOptions,
} from "./response-trimmer.js";

// Dry-run mode
export {
  configureDryRunMode,
  isDryRunEnabled,
  withDryRun,
  getRegisteredOutputSchema,
  DRY_RUN_INTERCEPTS,
} from "./dry-run.js";

// Empty output schema for void tools
export {
  emptyOutputSchema,
  emptyOutputShape,
  withEmptyOutput,
  type EmptyOutputShape,
} from "./empty-output.js";

// Server reference (for tools that need elicitation)
export {
  setServerRef,
  getServerRef,
  clearServerRef,
} from "./server-ref.js";

// Strict JSON Schema (draft 2020-12) tool schemas — works around an
// upstream @modelcontextprotocol/sdk bug that always advertises draft-7
export { useDraft202012ToolSchemas } from "./strict-json-schema-tools.js";
// Opt-in: reject tool calls with argument keys the input schema doesn't declare
export { useStrictToolArguments } from "./strict-tool-arguments.js";
export { useInputValidationTelemetry } from "../telemetry/input-validation-telemetry.js";

// Elicitation helpers
export {
  confirmAction,
  ConfirmationTimeoutError,
  ElicitationUnsupportedError,
  type ConfirmActionOptions,
} from "./elicitation.js";

// Chained result extraction
export { extractChainedResult } from "./chained-result.js";


// Cursor-based pagination
export {
  withCursorPagination,
  encodeCursor,
  decodeCursor,
  computeNextCursor,
  type CursorPaginationOptions,
  type CursorPaginatedArgs,
} from "./cursor-pagination.js";

// URL helpers
export { normalizeBaseUrl, isLoopbackUrl } from "./url.js";

// Telemetry (the decorator lives in ../telemetry; re-exported here because
// withStandardDecorators applies it and callers look for it alongside the other
// decorators)
export {
  withTelemetry,
  setTelemetryAdapter,
  getTelemetryAdapter,
  clearTelemetryAdapter,
  passThroughAdapter,
  registerToolCollection,
  getToolCollection,
  clearToolCollections,
  TelemetryAttributes,
  TOOLS_CALL_METHOD,
  type TelemetryAdapter,
  type TelemetrySpan,
  type SpanAttributes,
  type AttributeValue,
  type ToolOutcome,
} from "../telemetry/index.js";
