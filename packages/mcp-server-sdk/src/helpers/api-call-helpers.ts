/**
 * API Call Helpers
 *
 * This module provides helper functions for executing API calls with
 * standardized error handling and response formatting for MCP tools.
 *
 * ## Why This Pattern Exists
 * Simple CRUD tools (80%+ of tools) need identical:
 * - Error handling (400s → ProblemDetails)
 * - Response format (structuredContent for MCP)
 *
 * ## When to Use Helpers
 * - DELETE operations: `executeVoidApiCall`
 * - GET single item: `executeGetApiCall`
 * - GET collections/arrays: `executeGetItemsApiCall`
 * - Simple PUT/POST (no response body): `executeVoidApiCall`
 *
 * ## When to Go Manual
 * - Creating entities (need UUID generation)
 * - Response transformation (custom output)
 * - Custom status handling (e.g., 202 Accepted)
 * - Complex request building
 *
 * ## CRITICAL: Always pass CAPTURE_RAW_HTTP_RESPONSE
 * Without it, the client may throw on 400+ errors instead of returning them.
 * The helpers expect HttpResponse, not direct data/void.
 *
 * ## Configuration
 * Before using the helpers, configure the API client provider:
 * ```typescript
 * import { configureApiClient } from '@umbraco-cms/mcp-server-sdk';
 * configureApiClient(() => MyApiClient.getClient());
 * ```
 */

import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ProblemDetails } from "./problem-details.js";
import { resolveStatusText } from "./status-text.js";
import { createToolResult } from "./tool-result.js";
import { pickFields, omitFields } from "./response-trimmer.js";
import { assertModuleFallbackAllowed, getActiveRequestContext } from "../request-context/async-request-context.js";

/**
 * Transport-agnostic HTTP response interface.
 * Compatible with native fetch Response wrappers and any other HTTP client
 * that provides status, statusText, and data.
 */
export interface HttpResponse<T = unknown> {
  status: number;
  statusText: string;
  data: T;
  headers?: Record<string, string>;
}

/**
 * Custom error class for API errors.
 * Contains ProblemDetails for structured error information.
 * The withErrorHandling decorator catches this and converts to tool result.
 */
export class UmbracoApiError extends Error {
  constructor(public readonly problemDetails: ProblemDetails) {
    super(UmbracoApiError.formatMessage(problemDetails));
    this.name = 'UmbracoApiError';
  }

  /** `detail`, else `<title> (HTTP <status>)`, else `HTTP <status>` — never contains `undefined`. */
  private static formatMessage({ detail, title, status }: ProblemDetails): string {
    if (detail) return detail;
    if (title) return status === undefined ? title : `${title} (HTTP ${status})`;
    return `HTTP ${status ?? 'error'}`;
  }
}

/** Longest string body kept as `detail`, so an HTML error page can't flood the tool result. */
const MAX_STRING_DETAIL_LENGTH = 500;

/**
 * Builds ProblemDetails from an error response, always carrying the HTTP status.
 * A numeric status supplied by the body wins; a string body (e.g. an HTML 502) becomes `detail`.
 * A body with neither `detail` nor `title` (null, array, `{}`) falls back to `statusText` (or the standard reason phrase for the status, since HTTP/2 sends none) as the `title`, so the message keeps the status.
 * Use this wherever you construct an `UmbracoApiError` from a raw response.
 */
export function toProblemDetails(
  response: Pick<HttpResponse<unknown>, 'status' | 'statusText' | 'data'>
): ProblemDetails {
  const body = response.data;
  const statusText = resolveStatusText(response.status, response.statusText);
  if (typeof body === 'string' && body.trim()) {
    return { status: response.status, detail: body.trim().slice(0, MAX_STRING_DETAIL_LENGTH) };
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const problem = body as ProblemDetails;
    const status = typeof problem.status === 'number' ? problem.status : response.status;
    if (!problem.detail && !problem.title && statusText) {
      return { ...problem, status, title: statusText };
    }
    return { ...problem, status };
  }
  return statusText
    ? { status: response.status, title: statusText }
    : { status: response.status };
}

/**
 * Default for the `TClient` type parameters below. `any` so a call such as
 * `executeGetApiCall((client) => client.getItemById(id))` compiles without
 * naming the generated client's type; pass `TClient` for a typed client.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DefaultApiClient = any;

/**
 * Function type for providing the API client instance.
 * Configure this once at startup with configureApiClient().
 */
export type ClientProvider<TClient = DefaultApiClient> = () => TClient;

// Store the configured client provider
let clientProvider: ClientProvider | null = null;

/**
 * Configures the API client provider for all API call helpers.
 * Call this once at application startup.
 *
 * This is a **module-level fallback** for stdio, CLI and tests. An
 * `apiClientProvider` in the active per-request store
 * (`runWithRequestContext`) wins over it; this provider is used whenever the
 * active store has no `apiClientProvider` (or no store is active). Hosted code must not call
 * this: module scope is shared by every MCP session (Durable Object) in a
 * Cloudflare isolate. Hosted code keeps per-session values (tokens, clients,
 * servers, token keys) in the per-request store and reads them through its
 * accessors.
 *
 * @param provider - Function that returns the API client instance
 *
 * @example
 * ```typescript
 * import { UmbracoManagementClient } from './api/client.js';
 * configureApiClient(() => UmbracoManagementClient.getClient());
 * ```
 */
export function configureApiClient<TClient>(provider: ClientProvider<TClient>): void {
  clientProvider = provider as ClientProvider;
}

/**
 * Gets the configured API client: the active per-request store's
 * `apiClientProvider` when there is one, else the module provider from
 * `configureApiClient()`.
 * Throws if neither is set.
 * @internal
 */
export function getApiClient<TClient>(): TClient {
  const sessionProvider = getActiveRequestContext()?.apiClientProvider;
  if (sessionProvider) {
    return sessionProvider() as TClient;
  }
  assertModuleFallbackAllowed("getApiClient()");
  if (!clientProvider) {
    throw new Error(
      'API client not configured. Call configureApiClient() at application startup.'
    );
  }
  return clientProvider() as TClient;
}

/**
 * Function signature for API calls that return an HttpResponse.
 * Use with CAPTURE_RAW_HTTP_RESPONSE to get the full response object.
 */
export type ApiCallFn<T = unknown, TClient = DefaultApiClient> = (client: TClient) => Promise<HttpResponse<T>>;

/**
 * Options that configure the HTTP client to return the raw response object instead of just the data.
 *
 * ## What This Does
 * - `returnFullResponse: true` - Returns `HttpResponse` instead of `response.data`
 * - `validateStatus: () => true` - Prevents throwing on 400/500 status codes
 *
 * ## Why This Is Required
 * The helper functions (`executeVoidApiCall`, `executeGetApiCall`) need the full response
 * to check status codes and extract ProblemDetails on errors. Without these options:
 * - The client may throw on 400+ errors (breaking our status code handling)
 * - We only get the response body, not the status code
 *
 * ## IMPORTANT
 * You MUST pass this to every API call when using the helper functions.
 * Forgetting this option will cause silent failures or incorrect error handling.
 *
 * @example
 * ```typescript
 * // Correct - helpers receive HttpResponse with status code
 * client.deleteDataTypeById(id, CAPTURE_RAW_HTTP_RESPONSE)
 *
 * // WRONG - helpers receive undefined/void, status checking fails
 * client.deleteDataTypeById(id)
 * ```
 */
export const CAPTURE_RAW_HTTP_RESPONSE = {
  returnFullResponse: true,
  validateStatus: () => true,
} as const;

/**
 * Options for customizing API call behavior.
 */
export interface ApiCallOptions<T = unknown> {
  /** Treat as void operation - don't include response data in result */
  void?: boolean;
  /** Custom success message to include in the response */
  successMessage?: string;
  /** Additional status codes to treat as success beyond 200-299 */
  acceptedStatusCodes?: number[];
  /** Transform the error before returning */
  transformError?: (error: ProblemDetails) => ProblemDetails;
  /** Transform success data before returning */
  transformData?: (data: T) => unknown;
  /** Only include these top-level keys in the response (field mask) */
  fields?: string[];
  /** Exclude these top-level keys from the response */
  excludeFields?: string[];
}

/**
 * Validates the API response and returns it as an HttpResponse.
 * Logs warnings if the response doesn't look like an HttpResponse.
 * @internal
 */
function validateApiResponse<T>(
  result: unknown
): { valid: true; response: HttpResponse<T | ProblemDetails> } | { valid: false; fallback: T | undefined } {
  if (result === undefined || result === null) {
    console.warn(
      '[MCP Tool Warning] API call returned undefined/null. ' +
      'Did you forget to pass CAPTURE_RAW_HTTP_RESPONSE to the API method?'
    );
    return { valid: false, fallback: undefined };
  }

  if (typeof result !== 'object' || !('status' in result)) {
    console.warn(
      '[MCP Tool Warning] API call did not return an HttpResponse. ' +
      `Expected { status, data, ... } but got: ${typeof result}. ` +
      'Did you forget to pass CAPTURE_RAW_HTTP_RESPONSE to the API method?'
    );
    return { valid: false, fallback: result as T };
  }

  return { valid: true, response: result as HttpResponse<T | ProblemDetails> };
}

/**
 * Checks if the HTTP status code indicates success.
 * @internal
 */
function isSuccessStatus(status: number, acceptedStatusCodes?: number[]): boolean {
  return (status >= 200 && status < 300) ||
    (acceptedStatusCodes?.includes(status) ?? false);
}

/**
 * Core API call executor with unified options.
 * Returns success results, throws UmbracoApiError on failures.
 * Error handling is centralized in the withErrorHandling decorator.
 * @internal
 */
async function executeApiCallInternal<T = unknown, TClient = DefaultApiClient>(
  apiCall: (client: TClient) => Promise<HttpResponse<T | ProblemDetails> | unknown>,
  options?: ApiCallOptions<T>
): Promise<CallToolResult> {
  const client = getApiClient<TClient>();
  const result = await apiCall(client);

  const validation = validateApiResponse<T>(result);

  if (!validation.valid) {
    // Fallback behavior for invalid responses
    if (options?.void) {
      return createToolResult();
    }
    return createToolResult(validation.fallback);
  }

  const response = validation.response;

  if (isSuccessStatus(response.status, options?.acceptedStatusCodes)) {
    // Success
    if (options?.void) {
      if (options.successMessage) {
        return createToolResult({ message: options.successMessage });
      }
      return createToolResult();
    }

    // GET with data
    let data: unknown = options?.transformData
      ? options.transformData(response.data as T)
      : response.data;

    // Apply field masks if specified
    if (data && typeof data === "object" && !Array.isArray(data)) {
      if (options?.fields) {
        data = pickFields(data as Record<string, unknown>, options.fields);
      } else if (options?.excludeFields) {
        data = omitFields(data as Record<string, unknown>, options.excludeFields);
      }
    }

    return createToolResult(data);
  }

  // Error - throw for decorator to handle
  let errorData: ProblemDetails = toProblemDetails(response);

  if (options?.transformError) {
    errorData = options.transformError(errorData);
  }

  throw new UmbracoApiError(errorData);
}

/**
 * Processes the HTTP response from a void operation (DELETE, PUT, POST without response body).
 *
 * ## What This Does
 * 1. Checks if status code is 200-299 (success)
 * 2. Success: Returns empty tool result (no structuredContent for void operations)
 * 3. Error: Throws UmbracoApiError for decorator to handle
 *
 * ## Usage
 * This is an internal helper used by `executeVoidApiCall`. You typically don't
 * call this directly unless building custom handlers.
 *
 * @param response - The HttpResponse from the API call (requires CAPTURE_RAW_HTTP_RESPONSE)
 * @returns Tool result with success (empty)
 * @throws UmbracoApiError on non-2xx status codes
 */
export function processVoidResponse(
  response: HttpResponse<ProblemDetails | void>
): CallToolResult {
  // Success status codes (200-299)
  if (response.status >= 200 && response.status < 300) {
    return createToolResult();
  }

  // Error status codes (400+, 500+, etc.) - throw for decorator to handle
  throw new UmbracoApiError(toProblemDetails(response));
}

/**
 * Executes a void API call (DELETE, PUT, POST without response body) and handles the response.
 *
 * ## What This Function Does
 * 1. Gets the configured API client
 * 2. Executes your API call
 * 3. Interprets HTTP status: 200-299 = success, else = error
 * 4. Returns MCP-formatted response with ProblemDetails on error
 *
 * ## IMPORTANT: You MUST pass CAPTURE_RAW_HTTP_RESPONSE
 * Without it, the underlying transport throws on 400+ errors instead of
 * returning them, breaking the status code handling in this function.
 *
 * @param apiCall - Function receiving the client and returning the API promise
 * @returns MCP tool result with success (empty) or ProblemDetails error
 *
 * @example
 * ```typescript
 * return executeVoidApiCall((client) =>
 *   client.deleteDataTypeById(id, CAPTURE_RAW_HTTP_RESPONSE)
 * );
 * ```
 */
export function executeVoidApiCall<TClient = DefaultApiClient>(
  apiCall: (client: TClient) => Promise<HttpResponse<ProblemDetails | void> | unknown>
): Promise<CallToolResult> {
  return executeApiCallInternal<void, TClient>(apiCall, { void: true });
}


/**
 * Executes a GET API call and handles the response.
 *
 * ## What This Function Does
 * 1. Gets the configured API client
 * 2. Executes your API call
 * 3. Interprets HTTP status: 200-299 = success with data, else = error
 * 4. Returns MCP-formatted response with data on success, ProblemDetails on error
 *
 * ## IMPORTANT: You MUST pass CAPTURE_RAW_HTTP_RESPONSE
 * Without it, the underlying transport throws on 400+ errors instead of
 * returning them, breaking the status code handling in this function.
 *
 * @typeParam T - The expected response data type on success
 * @param apiCall - Function receiving the client and returning the API promise
 * @returns MCP tool result with structured data on success or ProblemDetails error
 *
 * @example
 * ```typescript
 * return executeGetApiCall((client) =>
 *   client.getDataTypeById(id, CAPTURE_RAW_HTTP_RESPONSE)
 * );
 * ```
 */
export function executeGetApiCall<T = unknown, TClient = DefaultApiClient>(
  apiCall: (client: TClient) => Promise<HttpResponse<T | ProblemDetails> | unknown>
): Promise<CallToolResult> {
  return executeApiCallInternal<T, TClient>(apiCall);
}


/**
 * Options for customizing void API call behavior.
 * Subset of ApiCallOptions without void/transformData (which don't apply to void operations).
 */
export type VoidApiCallOptions = Omit<ApiCallOptions, 'void' | 'transformData'>;

/**
 * Executes a void API call with optional customization.
 *
 * Use this when you need slight customization (custom success message, extra status codes)
 * without abandoning the helper pattern entirely.
 *
 * ## When to Use This vs executeVoidApiCall
 * - Use `executeVoidApiCall` for standard DELETE/PUT/POST operations
 * - Use `executeVoidApiCallWithOptions` when you need:
 *   - Custom success message
 *   - Accept 202 or other non-2xx status codes as success
 *   - Transform errors before returning
 *
 * @param apiCall - Function receiving the client and returning the API promise
 * @param options - Optional customization options
 * @returns MCP tool result with success or ProblemDetails error
 *
 * @example Accept 202 Accepted as success
 * ```typescript
 * return executeVoidApiCallWithOptions(
 *   (client) => client.triggerAsyncOperation(id, CAPTURE_RAW_HTTP_RESPONSE),
 *   { acceptedStatusCodes: [202] }
 * );
 * ```
 *
 * @example Custom success message
 * ```typescript
 * return executeVoidApiCallWithOptions(
 *   (client) => client.deleteItem(id, CAPTURE_RAW_HTTP_RESPONSE),
 *   { successMessage: "Item successfully deleted" }
 * );
 * ```
 */
export function executeVoidApiCallWithOptions<TClient = DefaultApiClient>(
  apiCall: (client: TClient) => Promise<HttpResponse<ProblemDetails | void> | unknown>,
  options?: VoidApiCallOptions
): Promise<CallToolResult> {
  return executeApiCallInternal<void, TClient>(apiCall, { ...options, void: true });
}


/**
 * Executes a GET API call that returns a collection and wraps it as { items: T }.
 *
 * ## What This Function Does
 * 1. Gets the configured API client
 * 2. Executes your API call
 * 3. Interprets HTTP status: 200-299 = success with data, else = error
 * 4. Wraps the response as { items: response }
 * 5. Returns MCP-formatted response
 *
 * ## When to Use This
 * Many API endpoints return arrays or collections that need to be wrapped
 * in an { items: [...] } structure for the MCP response format. Use this helper
 * for tree operations, collection endpoints, and search results.
 *
 * ## IMPORTANT: You MUST pass CAPTURE_RAW_HTTP_RESPONSE
 * Without it, the underlying transport throws on 400+ errors instead of
 * returning them, breaking the status code handling in this function.
 *
 * @typeParam T - The expected response data type (usually an array or collection)
 * @param apiCall - Function receiving the client and returning the API promise
 * @returns MCP tool result with { items: data } on success or ProblemDetails error
 *
 * @example Tree ancestors
 * ```typescript
 * return executeGetItemsApiCall((client) =>
 *   client.getTreeDocumentTypeAncestors(params, CAPTURE_RAW_HTTP_RESPONSE)
 * );
 * ```
 *
 * @example Search results
 * ```typescript
 * return executeGetItemsApiCall((client) =>
 *   client.getFilterDataType(params, CAPTURE_RAW_HTTP_RESPONSE)
 * );
 * ```
 */
export function executeGetItemsApiCall<T = unknown, TClient = DefaultApiClient>(
  apiCall: (client: TClient) => Promise<HttpResponse<T | ProblemDetails> | unknown>
): Promise<CallToolResult> {
  return executeApiCallInternal<T, TClient>(apiCall, {
    transformData: (data) => ({ items: data })
  });
}
