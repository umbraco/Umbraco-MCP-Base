/**
 * @umbraco-cms/mcp-server-sdk
 *
 * Umbraco-specific MCP infrastructure and patterns for building MCP servers
 * that expose Umbraco APIs.
 *
 * @packageDocumentation
 */

// ============================================================================
// Tool Creation Helpers
// ============================================================================

export {
  configureToolResultMode,
  createToolResult,
  createToolResultError,
} from "./helpers/tool-result.js";

export {
  withErrorHandling,
  withPreExecutionCheck,
  compose,
  createToolAnnotations,
  withStandardDecorators,
  configurePreExecutionHook,
  type PreExecutionHook,
} from "./helpers/tool-decorators.js";

export {
  executeVoidApiCall,
  executeGetApiCall,
  executeGetItemsApiCall,
  executeVoidApiCallWithOptions,
  processVoidResponse,
  CAPTURE_RAW_HTTP_RESPONSE,
  UmbracoApiError,
  toProblemDetails,
  configureApiClient,
  getApiClient,
  type HttpResponse,
  type ApiCallFn,
  type ApiCallOptions,
  type VoidApiCallOptions,
  type ClientProvider,
} from "./helpers/api-call-helpers.js";

export {
  ToolValidationError,
  type ValidationErrorDetails,
} from "./helpers/tool-validation-error.js";

export {
  type ProblemDetails,
} from "./helpers/problem-details.js";

// Input Sanitization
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
} from "./helpers/input-sanitizer.js";

// Response Trimming
export {
  trimArrayResponse,
  summarizeDeepResponse,
  estimateTokenSize,
  pickFields,
  omitFields,
  type TrimArrayOptions,
  type SummarizeDeepOptions,
} from "./helpers/response-trimmer.js";

// Dry-Run Mode
export {
  configureDryRunMode,
  isDryRunEnabled,
  withDryRun,
  getRegisteredOutputSchema,
  DRY_RUN_INTERCEPTS,
} from "./helpers/dry-run.js";

// Empty output schema for void tools
export {
  emptyOutputSchema,
  emptyOutputShape,
  withEmptyOutput,
  type EmptyOutputShape,
} from "./helpers/empty-output.js";

// Server Reference (for tools that need elicitation)
export {
  setServerRef,
  getServerRef,
  clearServerRef,
} from "./helpers/server-ref.js";

// Strict JSON Schema (draft 2020-12) tool schemas — works around an
// upstream @modelcontextprotocol/sdk bug that always advertises draft-7
export { useDraft202012ToolSchemas } from "./helpers/strict-json-schema-tools.js";
// Opt-in: reject tool calls with argument keys the input schema doesn't declare
export { useStrictToolArguments } from "./helpers/strict-tool-arguments.js";
// Telemetry for calls the MCP SDK rejects against a tool's input schema before
// any decorator runs — call it next to useDraft202012ToolSchemas
export { useInputValidationTelemetry } from "./telemetry/input-validation-telemetry.js";
export { toolCallExtraIndex } from "./helpers/tool-call-params.js";

// Elicitation Helpers
export {
  confirmAction,
  ConfirmationTimeoutError,
  ElicitationUnsupportedError,
  type ConfirmActionOptions,
} from "./helpers/elicitation.js";

// Cross-host confirmation surfaces. `requestApproval` elicits on terminal
// hosts and auto-accepts on GUI hosts (where the host's native per-tool
// permission UI is already the consent boundary). Capability helpers are
// exposed so callers can branch on host shape if they need to.
export {
  hostSupportsMcpApps,
  getSupportedElicitationKind,
  getClientElicitationCapabilities,
  requestApproval,
  type ClientElicitationCapabilities,
  type RequestApprovalOptions,
} from "./widgets/index.js";

// Chained Result Extraction
export { extractChainedResult } from "./helpers/chained-result.js";

// Cursor-Based Pagination
export {
  withCursorPagination,
  encodeCursor,
  decodeCursor,
  computeNextCursor,
  type CursorPaginationOptions,
  type CursorPaginatedArgs,
} from "./helpers/cursor-pagination.js";

// URL helpers
export { normalizeBaseUrl, isLoopbackUrl } from "./helpers/url.js";
export {
  resolveMediaTypeId,
  clearMediaTypeIdCache,
  type ResolveMediaTypeIdOptions,
  type MediaTypeResolverClient,
} from "./helpers/resolve-media-type-id.js";

// ============================================================================
// Telemetry
// ============================================================================
//
// `withTelemetry` is already applied by `withStandardDecorators`, so tools need
// nothing. Hosts register an adapter to decide where spans go — the SDK ships
// no tracing implementation, because the hosted Workers use `cloudflare:workers`
// (see `telemetry/adapter.ts`). Without an adapter, every tool call runs through
// a pass-through that records nothing.
export {
  setTelemetryAdapter,
  getTelemetryAdapter,
  clearTelemetryAdapter,
  passThroughAdapter,
  registerToolCollection,
  getToolCollection,
  clearToolCollections,
  withTelemetry,
  TelemetryAttributes,
  TOOLS_CALL_METHOD,
  TELEMETRY_CONTEXT_KEY,
  getRequestTelemetryContext,
  applyRequestTelemetryAttributes,
  prepareRequestTelemetryContext,
  withRequestTelemetryContext,
  type TelemetryAdapter,
  type TelemetrySpan,
  type SpanAttributes,
  type AttributeValue,
  type ToolOutcome,
  type RequestTelemetryContext,
  type WithTelemetryContext,
} from "./telemetry/index.js";

// ============================================================================
// Request-Scoped Umbraco Version
// ============================================================================
//
// The connected Umbraco's version, carried per request on the tool call's
// `extra` (never a module global — one Worker isolate serves many sites).
// Hosts attach it with `withRequestUmbracoVersion` and enter the async store
// with `runWithRequestContext`; tools and collections read it with
// `getUmbracoVersion` and gate with `isAtLeast`.
export {
  UMBRACO_VERSION_CONTEXT_KEY,
  getUmbracoVersion,
  withRequestUmbracoVersion,
  isAtLeast,
  type WithUmbracoVersionContext,
} from "./umbraco-version/request-context.js";

// The per-request store. Hosted hosts also put the session's own values in it
// (transport, API client provider, server, Umbraco auth) so nothing per
// session lives in module scope, which every session in a Worker isolate
// shares. `getSessionUmbracoAuth` is the accessor for raw `fetch` callers.
export {
  runWithRequestContext,
  getActiveRequestContext,
  pickCarriedRequestContext,
  getSessionUmbracoAuth,
  isRequestContextStoreAvailable,
  requireRequestContext,
  resetRequireRequestContext,
  isRequestContextRequired,
  type CarriedRequestContext,
  type RequestSessionContext,
  type RequestContextStore,
  type RequestTransport,
  type SessionUmbracoAuth,
} from "./request-context/async-request-context.js";

// CLI Introspection & Context Generation
export {
  toolToJsonSchema,
  toolToSummary,
  formatToolTable,
  generateContextFile,
  handleCliCommands,
  createPermissiveCodegenUser,
  type ToolSummary,
  type GenerateContextOptions,
  type HandleCliCommandsOptions,
} from "./cli/index.js";

// ============================================================================
// Types
// ============================================================================

export {
  type ToolDefinition,
  type ToolAnnotations,
  type UserModel,
  type BaseSliceName,
  baseSliceNames,
  allBaseSliceNames,
} from "./types/tool-definition.js";

export {
  type ToolCollectionMetadata,
  type ToolCollectionExport,
  type ToolCollectionToolsOptions,
} from "./types/tool-collection.js";

export {
  type CollectionConfiguration,
  DEFAULT_COLLECTION_CONFIG,
} from "./types/collection-configuration.js";

export {
  type ToolModeDefinition,
} from "./types/tool-mode.js";

// ============================================================================
// Configuration
// ============================================================================

export {
  createCollectionConfigLoader,
  type ServerConfigForCollections,
  type CollectionConfigLoaderOptions,
} from "./tool-filtering/collection-config-loader.js";

export {
  shouldIncludeTool,
  filterTools,
  type ToolFilterContext,
} from "./tool-filtering/tool-filter.js";

export { gatherChainedTools } from "./tool-filtering/gather-chained-tools.js";

export {
  validateSliceNames,
} from "./tool-filtering/slice-matcher.js";

export {
  validateModeNames,
  expandModesToCollections,
  getModeExpansionSummary,
  type ModeValidationResult,
} from "./tool-filtering/mode-expander.js";

// ============================================================================
// MCP Client (Chaining)
// ============================================================================

export {
  McpClientManager,
  createMcpClientManager,
  discoverProxiedTools,
  isProxiedToolName,
  parseProxiedToolName,
  createProxyHandler,
  proxiedToolsToDefinitions,
  jsonSchemaObjectToZodObject,
  type McpServerConfig,
  type McpClientOptions,
  type FilterConfig,
  type ProxiedTool,
  type JsonSchema,
} from "./mcp-client/index.js";

// ============================================================================
// Version Check
// ============================================================================

export {
  VersionCheckService,
  versionCheckService,
  checkUmbracoVersion,
  configureVersionCheckHook,
  getVersionCheckMessage,
  clearVersionCheckMessage,
  isToolExecutionBlocked,
  type VersionCheckClient,
  type CheckVersionOptions,
} from "./version-check/check-umbraco-version.js";

export {
  runStartupVersionCheck,
  prepareStartupVersionCheck,
  resolveExpectedUmbracoMajor,
  withVersionCheckDeadline,
  DEFAULT_VERSION_CHECK_TIMEOUT_MS,
  PARENT_CHECKED_MAJOR_ENV,
  chainedVersionCheckEnv,
  type StartupVersionCheckOptions,
  type PreparedStartupVersionCheck,
} from "./version-check/startup-version-check.js";

// ============================================================================
// Server Configuration
// ============================================================================

export {
  getServerConfig,
  resetServerConfig,
  type UmbracoAuthConfig,
  type UmbracoServerConfig,
  type ConfigFieldDefinition,
  type ConfigFieldType,
  type GetServerConfigOptions,
  type GetServerConfigResult,
} from "./config/config.js";

// ============================================================================
// Constants
// ============================================================================

export {
  BLANK_UUID,
  SERVER_INFORMATION_PATH,
  TRANSLATORS_USER_GROUP_ID,
  WRITERS_USER_GROUP_ID,
  Default_Memeber_TYPE_ID,
  TextString_DATA_TYPE_ID,
  MEDIA_PICKER_DATA_TYPE_ID,
  MEMBER_PICKER_DATA_TYPE_ID,
  TAG_DATA_TYPE_ID,
  FOLDER_MEDIA_TYPE_ID,
  IMAGE_MEDIA_TYPE_ID,
  FILE_MEDIA_TYPE_ID,
  VIDEO_MEDIA_TYPE_ID,
  AUDIO_MEDIA_TYPE_ID,
  ARTICLE_MEDIA_TYPE_ID,
  VECTOR_GRAPHICS_MEDIA_TYPE_ID,
  MEDIA_TYPE_FOLDER,
  MEDIA_TYPE_IMAGE,
  MEDIA_TYPE_FILE,
  MEDIA_TYPE_VIDEO,
  MEDIA_TYPE_AUDIO,
  MEDIA_TYPE_ARTICLE,
  MEDIA_TYPE_VECTOR_GRAPHICS,
  MEDIA_TYPE_ALIASES,
  STANDARD_MEDIA_TYPES,
} from "./constants/constants.js";

// ============================================================================
// File Utilities
// ============================================================================

export {
  detectFileExtensionFromBuffer,
} from "./file/detect-file-extension.js";

// ============================================================================
// HTTP Utilities
// ============================================================================

export {
  // Singleton exports (recommended for most use cases)
  initializeUmbracoFetch,
  isUmbracoFetchInitialized,
  clearUmbracoFetchToken,
  UmbracoManagementClient,
  // Custom transport for specialized environments
  setCustomTransport,
  // Factory for advanced use cases
  createUmbracoFetchClient,
  // Request building, shared with other Umbraco fetch clients (e.g. hosted)
  buildFetchBody,
  assertSafeRequestPath,
  serializeParams,
  // Types
  type UmbracoFetchAuthConfig,
  type UmbracoManagementClientOptions,
  type CustomTransport,
  type CreateUmbracoFetchClientOptions,
  type UmbracoFetchClientResult,
} from "./http/index.js";

// The Orval codegen helpers are deliberately **not** re-exported here. They
// import `fs`/`path` and only run at build time, whereas this barrel is what
// `@umbraco-cms/mcp-hosted` and `template/src/worker.ts` bundle into a
// Cloudflare Worker. Re-exporting them would leave the Worker bundle relying on
// treeshaking and `nodejs_compat_v2` to drop Node builtins it can't use.
//
// Import them from `@umbraco-cms/mcp-server-sdk/orval` instead — see
// `src/orval/index.ts`.
