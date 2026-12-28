/**
 * Cloudflare Worker Environment Bindings
 *
 * Defines the environment interface for hosted MCP servers running on
 * Cloudflare Workers. These bindings are configured in wrangler.toml
 * and secrets are set via `wrangler secret put`.
 */

// ============================================================================
// OAuth Provider Types
// ============================================================================

/**
 * OAuth authorization request from an MCP client, as parsed by the
 * OAuthProvider's `parseAuthRequest()`.
 *
 * Defined here (rather than importing from `@cloudflare/workers-oauth-provider`)
 * because the provider package is a Wrangler virtual module only available
 * at wrangler build time, not at library compile time.
 */
export interface OAuthAuthRequest {
  responseType: string;
  clientId: string;
  redirectUri: string;
  scope: string[];
  state: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  resource?: string | string[];
}

/**
 * Subset of the OAuthProvider helper methods injected into the Worker
 * environment as `env.OAUTH_PROVIDER` by `@cloudflare/workers-oauth-provider`.
 */
export interface OAuthProviderHelpers {
  parseAuthRequest(request: Request): Promise<OAuthAuthRequest>;
  completeAuthorization(options: {
    request: OAuthAuthRequest;
    userId: string;
    metadata: unknown;
    scope: string[];
    props: unknown;
  }): Promise<{ redirectTo: string }>;
  lookupClient(clientId: string): Promise<unknown>;
  /**
   * Revokes an outer (Worker-issued) grant and every token minted from it.
   * Used to send a client back through sign-in once its inner Umbraco token
   * entry is gone (see `createSiteRoutingApiHandler`).
   */
  revokeGrant(grantId: string, userId: string): Promise<void>;
}

// ============================================================================
// Worker Environment
// ============================================================================

/**
 * Environment bindings for a hosted Umbraco MCP Worker.
 *
 * Required secrets (set via `wrangler secret put`):
 * - UMBRACO_OAUTH_CLIENT_ID
 *
 * Required bindings (configured in wrangler.toml):
 * - OAUTH_KV: KV namespace for token storage
 * - MCP_AGENT: Durable Object namespace for stateful MCP sessions
 *
 * Injected by OAuthProvider at runtime:
 * - OAUTH_PROVIDER: Helper methods for OAuth flow management
 */
export interface HostedMcpEnv {
  // Umbraco instance configuration
  /** Base URL of the Umbraco instance (e.g., https://my-umbraco.example.com) */
  UMBRACO_BASE_URL: string;
  /** Optional HTTP base URL for server-side calls (token exchange, API).
   *  Use when workerd can't reach UMBRACO_BASE_URL (e.g. self-signed cert in local dev). */
  UMBRACO_SERVER_URL?: string;

  // Umbraco OAuth client (registered as a public client in Umbraco's OpenIdDict)
  /** OAuth client ID registered in Umbraco */
  UMBRACO_OAUTH_CLIENT_ID: string;
  /** OAuth client secret (optional, only needed for confidential clients) */
  UMBRACO_OAUTH_CLIENT_SECRET?: string;

  /**
   * @deprecated Not read by this package: sign-in state lives in KV and
   * stored Umbraco tokens are encrypted with a key derived per sign-in.
   * Existing deployments can leave the secret in place or remove it.
   */
  COOKIE_ENCRYPTION_KEY?: string;

  // KV namespaces
  /** KV namespace for encrypted token storage */
  OAUTH_KV: KVNamespace;

  // Router (optional, see `auth/login-store.ts`)
  /**
   * The login store shared with a router Worker and the other Workers behind
   * it. Used instead of `OAUTH_KV` for requests on a `ROUTER_HOSTS` host.
   * Required when `ROUTER_HOSTS` is set: such requests fail without it.
   */
  OAUTH_KV_SHARED?: KVNamespace;
  /**
   * Comma-separated router hostnames (`host` or `host:port`, as in
   * `URL.host`). Requests arriving on one of them use `OAUTH_KV_SHARED`;
   * every other request uses `OAUTH_KV`. Unset or empty: no router, and the
   * Worker behaves as before.
   */
  ROUTER_HOSTS?: string;

  // Durable Objects
  /** Durable Object namespace for stateful MCP sessions */
  MCP_AGENT: DurableObjectNamespace;

  // OAuth Provider (injected by @cloudflare/workers-oauth-provider at runtime)
  /** Helper methods for managing OAuth authorization flows */
  OAUTH_PROVIDER: OAuthProviderHelpers;

  // Tool filtering (optional)
  /** Comma-separated tool mode names */
  UMBRACO_TOOL_MODES?: string;
  /** Comma-separated slice names to include */
  UMBRACO_INCLUDE_SLICES?: string;
  /** Comma-separated slice names to exclude */
  UMBRACO_EXCLUDE_SLICES?: string;
  /** Set to "true" to block write operations */
  UMBRACO_READONLY?: string;
  /**
   * Overrides the operator-configured `expectedUmbracoMajor` (normally the
   * generated `UMBRACO_TARGET_MAJOR`) for the version-mismatch check — set
   * only when deliberately targeting a different Umbraco major. Mirrors the
   * stdio entry point's `UMBRACO_EXPECTED_MAJOR` / `--umbraco-expected-major`.
   * A blank value falls back to the operator-configured one (the SDK's
   * `resolveExpectedUmbracoMajor`).
   */
  UMBRACO_EXPECTED_MAJOR?: string;

  // Multi-site (optional, alternative to per-env vars)
  /** JSON-encoded array of SiteConfig objects for multi-site deployments */
  UMBRACO_SITES?: string;

  // Consent tool selection (optional)
  /** Set to "true" to enable tool selection on the consent screen */
  ENABLE_CONSENT_TOOL_SELECTION?: string;

  // Umbraco Cloud (optional, consumed by `umbracoCloudSiteRouting`'s default `enabled`)
  /**
   * Set to "true" to enable URL-based cloud routing (`/at/{alias}/`) when
   * the worker uses `umbracoCloudSiteRouting`.
   *
   * The Cloud preset reads this at request time via its default `enabled`
   * predicate. When absent or not `"true"`, the library treats the Worker
   * as single-tenant: `/at/*` requests 401 from `OAuthProvider`'s token
   * check, `/authorize` ignores any `/at/{alias}` resource parameter, and
   * `umbracoCloudSiteRouting.resolveSite` returns null. Lets infra
   * (`wrangler.toml [vars]`) flip the mode at deploy time without consumer
   * source edits.
   *
   * Custom (non-Cloud) `SiteRoutingConfig` consumers don't read this var
   * — they pass their own `enabled?: (env) => boolean` predicate (or omit
   * it for always-on routing).
   */
  UMBRACO_CLOUD_ROUTING_ENABLED?: string;
  /** Cloud region used for `{alias}.{region}.umbraco.io` URL composition (default "euwest01"). */
  UMBRACO_CLOUD_REGION?: string;

  // Telemetry (optional)
  /**
   * HMAC key used to derive the `umbraco.mcp.tenant` span attribute from the
   * resolved `siteId` (generate with: openssl rand -hex 32; set via
   * `wrangler secret put TENANT_HASH_KEY`).
   *
   * Keyed rather than a plain digest so the alias→tenant mapping can't be
   * rebuilt from exported spans plus a list of Cloud aliases. Absent — local
   * dev, or a deployment that hasn't had the secret pushed — simply means no
   * tenant attribute; the plaintext alias is never emitted in its place.
   *
   * Changing the key re-labels every tenant from that point on, so treat it as
   * stable infrastructure rather than something to rotate casually.
   */
  TENANT_HASH_KEY?: string;

  /**
   * HMAC key used to derive the `umbraco.mcp.login_session` span attribute
   * from `umbracoTokenKey` (same generation/rotation mechanics as
   * `TENANT_HASH_KEY`). Optional: **falls back to `TENANT_HASH_KEY`** when
   * unset, so existing deployments need no change. Set this separately only
   * when tenant and login-session hashes need independent rotation policies
   * (e.g. rotating one after a suspected leak without relabeling the other's
   * historical span data) — otherwise one key for both is fine.
   */
  LOGIN_SESSION_HASH_KEY?: string;

  // Diagnostic (optional)
  /** Set to "true" to enable the /info diagnostic endpoint (dev-only) */
  ENABLE_INFO_ENDPOINT?: string;
  /**
   * Set to "true" to emit `[mcp-auth]` diagnostic logs covering token
   * store / refresh-request / refresh-result / 401 / retry paths. Off by
   * default — flip via `wrangler secret put LOG_AUTH` when debugging auth
   * regressions, then tail with `wrangler tail | grep mcp-auth`.
   */
  LOG_AUTH?: string;
}
