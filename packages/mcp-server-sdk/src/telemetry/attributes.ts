/**
 * Telemetry Attribute Names
 *
 * One place where span attribute keys are spelled, so the SDK, each host
 * adapter and the tests can't drift apart. Mirrors the way Umbraco.AI exposes
 * its tag names as `AITelemetry.Tags` constants rather than scattering string
 * literals.
 *
 * Naming follows the OpenTelemetry MCP / GenAI semantic conventions where they
 * exist (`mcp.*`, `gen_ai.*`) and an `umbraco.mcp.*` namespace for everything
 * they don't cover — the same split Umbraco.AI uses when it enriches standard
 * `gen_ai.*` spans with `umbraco.ai.*` tags.
 *
 * Note on the `mcp.*` keys: those attributes were deprecated in OTel's main
 * semantic-conventions registry and moved to `semantic-conventions-genai`,
 * where the method values are still Development-stability. They are used here
 * deliberately — a moving spec is still better than inventing our own spelling
 * for concepts it already names — but treat them as the part of this file most
 * likely to need revisiting, and don't "correct" them back to a local
 * namespace.
 */

/**
 * Span attribute keys emitted for MCP tool calls.
 *
 * Which layer supplies which key:
 * - **Tool-scoped** keys (`GEN_AI_TOOL_NAME` … `DRY_RUN`) are set by
 *   `withTelemetry`, which knows the tool but not the server or the request.
 * - **Server-scoped** keys (`SERVER_NAME` … `CLIENT_VERSION`) are set by the
 *   host's `TelemetryAdapter`. They must be constant for the lifetime of the
 *   host process/isolate — the adapter lives in module scope, so anything it
 *   closes over is shared by every span the isolate records.
 * - **Request-scoped** keys (`TENANT`, `REGION`, `LOGIN_SESSION`, `UMBRACO_VERSION`) reach
 *   `withTelemetry` on the tool call's own `context` argument, exactly as
 *   `MCP_SESSION_ID` does. See `request-context.ts` for why a closure would
 *   be wrong here.
 *
 * The SDK names all of them here so hosts agree on the spelling; it only sets
 * the tool-scoped and request-scoped ones.
 */
export const TelemetryAttributes = {
  /** JSON-RPC method being served. Always `tools/call` for tool spans. */
  MCP_METHOD_NAME: "mcp.method.name",
  /** MCP session identifier, when the transport supplies one. */
  MCP_SESSION_ID: "mcp.session.id",
  /**
   * Opaque identifier for one *login*, deliberately spelled differently from
   * `MCP_SESSION_ID`.
   *
   * `mcp.session.id` is minted fresh by the MCP transport on every reconnect,
   * which makes it the wrong granularity for "how many distinct people are
   * using this". This one is supplied by the host from whatever token the
   * login produced, so it survives MCP reconnects and only rotates when the
   * login itself does. Hosts must put an opaque value here — but "opaque"
   * alone isn't the bar: a value random from birth can still double as a
   * lookup key into a credential store elsewhere in the host (exactly what
   * `mcp-hosted`'s login token key is), and exporting *that* verbatim hands
   * anyone reading spans a way to pull live credentials, not just a way to
   * count logins. If the value serves double duty like that, key-hash it the
   * same way an identifying value like a tenant alias would be hashed —
   * never forward it as-is on the assumption that randomness alone is safe.
   */
  LOGIN_SESSION: "umbraco.mcp.login_session",
  /** Tool being invoked, e.g. `get-document-by-id`. */
  GEN_AI_TOOL_NAME: "gen_ai.tool.name",

  /** Owning tool collection, e.g. `document`. Absent unless registered — see `tool-collection-registry`. */
  COLLECTION: "umbraco.mcp.collection",
  /** Comma-joined slice names, e.g. `read,list`. Absent when the tool declares no slices. */
  SLICES: "umbraco.mcp.slices",
  /** How the call ended — see `ToolOutcome`. */
  OUTCOME: "umbraco.mcp.outcome",
  /**
   * Problem `title` (or the error class name) of a failed call, truncated to
   * 100 characters. For `input_validation_error`, the Zod issues as
   * `path: code` (caller-chosen path segments written as `*`, never values),
   * or just `unrecognized_keys` for a call rejected for undeclared keys.
   * High-cardinality: for trace search only, never a span-metrics dimension.
   */
  ERROR_TITLE: "umbraco.mcp.error.title",
  /** Problem `status` (or HTTP status) of a failed call. Same dimension rule as `ERROR_TITLE`. */
  ERROR_STATUS: "umbraco.mcp.error.status",
  /** Umbraco's `operationStatus` enum name, when present and well-formed. Same dimension rule as `ERROR_TITLE`. */
  ERROR_OPERATION_STATUS: "umbraco.mcp.error.operation_status",
  /** Mirrors `annotations.readOnlyHint`. */
  READ_ONLY: "umbraco.mcp.read_only",
  /** Mirrors `annotations.destructiveHint`. */
  DESTRUCTIVE: "umbraco.mcp.destructive",
  /** Whether dry-run mode intercepted this call. */
  DRY_RUN: "umbraco.mcp.dry_run",

  /** Adapter-supplied: MCP server name, e.g. `umbraco-cms-developer-mcp-17`. */
  SERVER_NAME: "umbraco.mcp.server.name",
  /** Adapter-supplied: MCP server version. */
  SERVER_VERSION: "umbraco.mcp.server.version",
  /** Adapter-supplied: Umbraco major the tools target. */
  UMBRACO_MAJOR: "umbraco.mcp.umbraco_major",
  /** Adapter-supplied: calling MCP client name from `initialize`, e.g. `claude-code`. */
  CLIENT_NAME: "umbraco.mcp.client.name",
  /** Adapter-supplied: calling MCP client version. */
  CLIENT_VERSION: "umbraco.mcp.client.version",
  /**
   * Opaque tenant key. Must be a keyed hash, never a plaintext Umbraco Cloud
   * project alias — the alias identifies a customer.
   *
   * Request-scoped, so hosts supply it through the per-call telemetry context
   * (see `request-context.ts`), never through the adapter's static attributes.
   */
  TENANT: "umbraco.mcp.tenant",
  /**
   * Hosting region the tenant resolved to, e.g. `euwest01`. Low cardinality
   * and not customer-identifying on its own, so it is emitted in plaintext
   * next to the hashed `TENANT`. Request-scoped, same carrier as `TENANT`.
   */
  REGION: "umbraco.mcp.region",
  /**
   * Raw version of the connected Umbraco, e.g. `17.6.0-rc.1`. Low cardinality
   * and not customer-identifying. Request-scoped: read from the tool call's
   * `context` via `getUmbracoVersion`, like `TENANT`.
   */
  UMBRACO_VERSION: "umbraco.mcp.umbraco_version",
} as const;

/** The only `mcp.method.name` value this module emits. Also the span-name prefix. */
export const TOOLS_CALL_METHOD = "tools/call";

/**
 * How a tool call ended.
 *
 * Deliberately mirrors the error taxonomy `withErrorHandling` already applies,
 * so a span's outcome and the error the caller received describe the same
 * event:
 *
 * | Outcome            | Cause |
 * | ------------------ | ----- |
 * | `success`          | Handler returned a result without `isError` |
 * | `error_result`     | Handler returned `isError: true` rather than throwing (e.g. a pre-execution block) |
 * | `validation_error` | `ToolValidationError` — business-rule rejection — or an `UmbracoApiError` with status 400/422 and a non-empty ASP.NET validation `errors` body |
 * | `client_error`     | `UmbracoApiError` with any other 4xx status (404, 409, a 400 without `errors`, ...) — Umbraco rejected the request. 401/403 are excluded, see `api_error` |
 * | `api_error`        | `UmbracoApiError` with a 5xx, 401 or 403 status or no status, or an error carrying `response.data` — the API answered, unhappily. 401/403 stay here deliberately: auth and permission problems are for operators to see |
 * | `handler_error`    | Any other `Error` — network failure or a bug in the tool |
 * | `confirmation_timeout` | `ConfirmationTimeoutError` — a confirmation prompt went unanswered, so nothing was changed. Not a fault, so it should not count as a system error |
 * | `input_validation_error` | The MCP SDK rejected the call's arguments against the tool's `inputSchema` before the handler ran (see `useInputValidationTelemetry`), or `useStrictToolArguments` rejected keys the schema doesn't declare. The caller sent arguments the schema doesn't allow, so — like `confirmation_timeout` — it is a client-side outcome and should not count as a system error |
 * | `unknown_error`    | A non-`Error` value was thrown |
 *
 * Kept to a small closed set on purpose: this is the highest-value dimension
 * for span-derived metrics, and metric cardinality is a cost.
 */
export type ToolOutcome =
  | "success"
  | "error_result"
  | "validation_error"
  | "client_error"
  | "api_error"
  | "handler_error"
  | "confirmation_timeout"
  | "input_validation_error"
  | "unknown_error";
