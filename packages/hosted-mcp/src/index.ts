/**
 * @umbraco-cms/mcp-hosted
 *
 * Hosted MCP server infrastructure for Umbraco on Cloudflare Workers.
 * Enables remote deployment of MCP servers with OAuth-based authentication
 * and Streamable HTTP transport.
 *
 * ## Architecture
 *
 * This package provides building blocks for hosted MCP servers.
 * The actual Worker entry point is defined in the consumer's worker.ts
 * because `agents/mcp` and `@cloudflare/workers-oauth-provider` are
 * Wrangler virtual modules only available at wrangler build time.
 *
 * This package provides:
 * - Auth handlers (Umbraco OAuth flow, consent screen)
 * - Fetch-based API client for the Workers runtime
 * - Per-request McpServer factory (tool registration, filtering)
 * - Worker config loader (env bindings to SDK config)
 * - Default route handler (callback, landing page)
 * - Multi-site support
 * - Type definitions
 *
 * @packageDocumentation
 */

// ============================================================================
// Worker Entry Helpers
// ============================================================================

export {
  createDefaultHandler,
  createWorkerExport,
  getServerOptions,
  buildConsentToolConfig,
  type HostedMcpServerOptions,
  type ChainedServerConsentConfig,
  type AuthProps,
} from "./server/worker-entry.js";

// ============================================================================
// Server Factory
// ============================================================================

export {
  createPerRequestServer,
  mergeConsentChoices,
  resolveRequestSite,
  runInSessionContext,
  UmbracoSignInUnavailableError,
  type SignInUnavailableReason,
  type CreateServerOptions,
  type InstructionsResolver,
  type SiteResolver,
} from "./server/create-server.js";

export {
  registerChainedTools,
  type RegisterChainedToolsOptions,
} from "./server/register-chained-tools.js";

// Behind a router: whether this MCP session came through a router host
// (`registerChainedTools` registers nothing for one).
export { isRouterSession } from "./auth/login-store.js";

// Behind a router: the OAuth provider version marker in the router's login
// store. The router writes it; Workers warn when their bundled version can't
// share the router's login records.
export {
  OAUTH_PROVIDER_MARKER_KEY,
  BUNDLED_OAUTH_PROVIDER_VERSION,
  areOAuthProviderVersionsCompatible,
  writeOAuthProviderMarker,
  warnOnOAuthProviderMismatch,
  type OAuthProviderMarker,
} from "./auth/oauth-provider-version.js";

// ============================================================================
// Telemetry
// ============================================================================
//
// Pass `telemetry: { tracing }` to `createPerRequestServer` and tool calls are
// traced. The factory is exported for consumers that build the adapter
// themselves (a chained-tool wrapper, say) rather than letting
// `createPerRequestServer` do it.
export {
  createCloudflareTracingAdapter,
  type CloudflareTracing,
  type CloudflareSpan,
  type CloudflareTracingAdapterOptions,
} from "./telemetry/cloudflare-tracing.js";

export {
  SERVER_INIT_SPAN,
  AUTH_REFRESH_SPAN,
  HostedTelemetryAttributes,
  type ServerInitMode,
  type AuthRefreshOutcome,
  type AuthRefreshFailureReason,
} from "./telemetry/attributes.js";

// Request-scoped span enrichment (tenant / region / login session).
// `createPerRequestServer` already applies these; exported for consumers that
// register tools themselves and want the same attribution.
export {
  resolveRequestTelemetry,
  hashWithKey,
} from "./telemetry/request-telemetry.js";

// ============================================================================
// Auth
// ============================================================================

export {
  createAuthorizeHandler,
  createCallbackHandler,
  createLogoutCallbackHandler,
} from "./auth/umbraco-handler.js";

export { FlowBindingError } from "./auth/flow-cookies.js";
export { UpstreamAuthorizationError } from "./auth/umbraco-handler.js";

export {
  getStoredUmbracoToken,
  refreshUmbracoToken,
  type RefreshTokenResult,
  type RefreshSuccess,
  type RefreshFailure,
  type RefreshFailureReason,
} from "./auth/token-storage.js";

export {
  type UmbracoUserInfo,
  type UmbracoAuthHandlerOptions,
  type ConsentChoices,
} from "./types/auth.js";

export {
  renderConsentScreen,
  consentResponse,
  type ConsentScreenOptions,
  type ConsentToolConfig,
  type ConsentModeOption,
} from "./auth/consent.js";

// ============================================================================
// HTTP Client
// ============================================================================

export {
  createUmbracoFetchClient,
  createFetchClientFromKV,
  CAPTURE_RAW_HTTP_RESPONSE,
  type UmbracoFetchClient,
  type UmbracoFetchClientConfig,
  type UmbracoFetchRequestConfig,
  type FetchClientOptions,
} from "./http/umbraco-fetch-client.js";

// ============================================================================
// Config
// ============================================================================

export {
  loadWorkerConfig,
  loadSiteConfig,
} from "./config/worker-config.js";

// ============================================================================
// Types
// ============================================================================

export {
  type HostedMcpEnv,
  type OAuthAuthRequest,
  type OAuthProviderHelpers,
} from "./types/env.js";

export {
  type SiteConfig,
  type MultiSiteConfig,
  type SiteRoutingConfig,
  type SiteRoutingResolver,
} from "./types/multi-site.js";

export {
  createSiteRouter,
  createSiteRoutingApiHandler,
  type SiteRoutingApiHandlerOptions,
} from "./site-routing/site-router.js";
