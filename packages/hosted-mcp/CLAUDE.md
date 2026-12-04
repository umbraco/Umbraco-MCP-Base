# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with the `@umbraco-cms/mcp-hosted` package.

## Package Overview

Building blocks for deploying Umbraco MCP servers to Cloudflare Workers with OAuth authentication and Streamable HTTP transport. Supports consent-screen tool selection, three-tier configuration, and multi-site deployments.

## Commands

```bash
npm run build              # Build with tsup
npm run compile            # Type-check only
npm run test               # Run unit tests (alias for test:unit)
npm run test:unit          # Unit tests (jest, in-package)
npm run test:integration   # Integration tests (wrangler unstable_dev, requires build)
npm run test:e2e           # E2E tests (Playwright, requires running Umbraco + Worker)
```

Build from monorepo root: `npm run build -w packages/hosted-mcp`

## Quality Gates

After every change:
1. TypeScript must compile cleanly: `npm run compile`
2. Unit tests must pass: `npm run test:unit`
3. Integration tests must pass: `npm run test:integration`
4. Never delete or skip a test to make it pass — fix the code or fix the test

E2E tests (`npm run test:e2e`) are run manually — they require a running Umbraco instance and Worker.

E2E testing helpers (`src/testing/`) drive the MCP Inspector, pinned to 1.0.1 via `SUPPORTED_INSPECTOR_VERSION` in `inspector.ts` (2.x and 1.0.7 break the helpers). Do not unpin or bump without verifying the E2E flow. Connection checks must use `getByText(..., { exact: true })` so "Disconnected" never matches "Connected".

## Architecture

This package provides **library code** that consumers use in their `worker.ts`. The actual Worker entry point is defined by the consumer because it uses Wrangler virtual modules (`agents/mcp`, `@cloudflare/workers-oauth-provider`) that are only available at wrangler build time.

### What this package provides:
- `createPerRequestServer()` - Per-request McpServer factory (with consent choice merging; always fetches the connected Umbraco version once per server creation and passes the raw string to `collection.tools(user, { umbracoVersion })` and the per-request store/tool `extra` — `undefined` when the fetch fails, never on the module-scoped tracing adapter; the same fetch feeds a per-request version-mismatch check folded into `instructions` when `expectedUmbracoMajor` is set — see the function's own doc comment for why it avoids the SDK's global `configureVersionCheckHook()`)
- `createWorkerExport()` - URL rewrite wrapper — serves landing page for browser GET `/`, rewrites MCP requests from `/` to `/mcp` for OAuthProvider
- `createDefaultHandler()` - Route handler for /authorize, /callback, and multi-site routes
- `getServerOptions()` - Config extraction helper
- `buildConsentToolConfig()` - Auto-generate consent tool config from mode registry
- `mergeConsentChoices()` - Narrow admin config with user consent choices
- `loadSiteConfig()` - Merge site-specific filter overrides
- Auth handlers (Umbraco OAuth flow, consent screen with tool selection)
- Fetch-based API client for the Workers runtime
- Worker config loader (env bindings to SDK config)
- Type definitions (`HostedMcpEnv`, `AuthProps`, `ConsentChoices`, `SiteConfig`, `MultiSiteConfig`)

### What the consumer provides (in worker.ts):
- `McpAgent` from `agents/mcp` (Wrangler virtual module)
- `OAuthProvider` from `@cloudflare/workers-oauth-provider` (Wrangler virtual module)
- Wrapping the OAuthProvider with `createWorkerExport()` to handle URL rewriting and the landing page
- Wiring these together with our building blocks
- Use `McpAgent.serve()` (Streamable HTTP), NOT `.mount()` (SSE legacy alias)
- Wrap `McpAgent.serve()` in `createSiteRoutingApiHandler()` for the OAuthProvider's `apiHandler`. When a session's Umbraco sign-in is gone, `createPerRequestServer` throws `UmbracoSignInUnavailableError` and serves no tools. Only this wrapper answers `401 invalid_token` and sends the client back to sign-in, on the same request whose failed start found the sign-in gone (it checks the stored entry again after a thrown error or 5xx); without it the session fails every request until the outer grant expires.
- Pass `{ binding: "MCP_AGENT" }` if the DO binding name differs from the default `MCP_OBJECT`
- Use `new_sqlite_classes` in wrangler.toml migrations (agents library requires SQLite)

### Three-tier configuration:
- **Admin** (env vars) - Maximum boundary: modes, slices, read-only
- **Operator** (worker.ts) - What's available: collections, modes, consent features, sites
- **User** (consent screen) - What they get (narrowed within admin + operator bounds)

## Source Structure

```
src/
├── auth/
│   ├── consent.ts              # Per-client consent screen with tool selection
│   ├── login-store.ts          # Login store by request host (OAUTH_KV vs a router's OAUTH_KV_SHARED)
│   ├── oauth-provider-version.ts # Router's OAuth provider version marker + mismatch warning
│   ├── token-storage.ts        # KV state management + Umbraco token storage/refresh
│   └── umbraco-handler.ts      # OAuth flow handlers (authorize, callback, consent parsing)
├── config/
│   └── worker-config.ts        # Load filter config + site config from Worker env
├── http/
│   └── umbraco-fetch-client.ts # fetch-based API client for Workers
├── server/
│   ├── create-server.ts        # Per-request McpServer factory + mergeConsentChoices
│   └── worker-entry.ts         # Default handler, multi-site routing, buildConsentToolConfig
├── types/
│   ├── auth.ts                 # Auth types (AuthProps, ConsentChoices, UmbracoAuthHandlerOptions)
│   ├── env.ts                  # HostedMcpEnv interface
│   └── multi-site.ts           # SiteConfig, MultiSiteConfig
└── index.ts                    # Public exports
```

## Key Dependencies

- `@umbraco-cms/mcp-server-sdk` - Reuses tool filtering, decorators, types
- `@modelcontextprotocol/sdk` - McpServer for per-request creation
- `@cloudflare/workers-types` (dev) - Type definitions for KV, Durable Objects

## Security

The package implements the MCP Authorization spec's Third-Party Authorization Flow:
- Token passthrough forbidden (Worker issues its own tokens)
- Per-client consent screen before Umbraco redirect (with optional tool selection)
- PKCE for all OAuth flows
- Single-use state parameters with 10-minute TTL
- Umbraco tokens stored in KV, never exposed to MCP clients
- Consent choices stored in KV state, narrowing-only model (user can't expand admin config). The config loader reads an empty mode or slice list as "no restriction", so a consent selection that shares nothing with the admin's list must resolve to no tools (`mergeConsentChoices`, `registerChainedTools`), never to an empty list
- Sign-in callback failures return fixed messages only: nothing from Umbraco's response, or from an unexpected error, reaches the browser (`SignInCallbackError`). Auth logs carry a login reference and an OAuth error code, never a token key or an upstream body
- A consent state is tied to the authorization request its screen was rendered for (`authRequestDigest`), and the screen lists only scopes this server supports
- Every grant has a `resource`, so every access token has an audience. Outside site routing a grant without one defaults to the Worker's origin, and `/token` drops a same-origin `resource` so the grant's own applies (`auth/own-resource.ts`)
- Under site routing the tenant client binding is checked against the client id the OAuth provider itself will use: the query string at `/authorize`, HTTP Basic or the form body at `/token`.
- Client registration requests are capped at 16 KB. The Worker does not rate-limit registration: Cloudflare's Workers Rate Limiting binding is approximate and did not hold a limit in testing, so a rate limit belongs in front of the Worker (for example a WAF rule)
- Behind a router (`auth/login-store.ts`): a request on a `ROUTER_HOSTS` host uses `OAUTH_KV_SHARED` instead of `OAUTH_KV`. `createWorkerExport` swaps the store for the request; `createSiteRoutingApiHandler` always overwrites `props.viaRouter` from the host, and `createPerRequestServer` swaps the session's store from it. `registerChainedTools` registers nothing for such a session: behind a router the editor Worker already serves the CMS tools. The swapped env must never keep `OAUTH_PROVIDER`: OAuthProvider caches its helpers on the env, bound to that env's `OAUTH_KV`, so a copied helper would use the wrong store. A router host without `OAUTH_KV_SHARED` fails rather than falling back to the Worker's own store
- On router requests `createWorkerExport` compares the Worker's bundled `@cloudflare/workers-oauth-provider` version with the router's `meta:oauth-provider` marker (`auth/oauth-provider-version.ts`) and logs a warning while they're incompatible; it never blocks. The version comes from importing the provider's `package.json`, which must stay external in `tsup.config.ts` (so each Worker's bundler resolves its own copy) and keep its `with { type: "json" }` attribute in the build output (Node refuses the import without it)
- MCP sessions are bound to the sign-in that started them: `createSiteRoutingApiHandler` hands the client `<session id>.<tag>` (an HMAC keyed by the sign-in's token key) and refuses any request whose tag doesn't match the caller's own sign-in
