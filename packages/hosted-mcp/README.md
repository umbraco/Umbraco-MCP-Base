# Hosted MCP Server for Umbraco

Deploy your Umbraco MCP server to Cloudflare Workers for remote access over the internet.

## What is Hosted MCP?

Hosted MCP enables AI assistants to access your Umbraco instance remotely via the MCP protocol over Streamable HTTP transport. Users authenticate as regular backoffice users through OAuth - no API keys or API users required.

**Local (stdio)** - MCP server runs on the developer's machine, communicates via stdin/stdout. Great for local development.

**Hosted (Cloudflare Workers)** - MCP server runs on the edge, communicates via HTTP. Enables team-wide access, remote AI assistants, and production deployments.

Both modes use the **same tool collections** - no code changes required.

## Key Concepts

**Streamable HTTP** — The MCP transport protocol used for hosted servers. Unlike stdio (stdin/stdout for local tools), Streamable HTTP sends MCP messages over standard HTTP requests, enabling remote access.

**Wrangler Virtual Modules** — `agents/mcp` and `@cloudflare/workers-oauth-provider` are provided by Wrangler at build time, not installed via npm. Your TypeScript editor won't resolve them — this is expected. This package re-exports the types you need (like `AuthProps` and `HostedMcpEnv`).

**Three-Tier Configuration** — Tool availability is controlled by three layers, each narrowing the one above:
- **Admin** (env vars) — Maximum boundary set by DevOps
- **Operator** (worker.ts code) — What's available, set by the developer
- **User** (consent screen) — What they get, chosen at authorization time

**Per-Request Server** — Each MCP request creates a fresh `McpServer` instance. Required by the MCP SDK to prevent data leakage between clients.

## Prerequisites

- [Cloudflare account](https://dash.cloudflare.com/sign-up)
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) (`npm install -g wrangler`)
- An Umbraco instance with Management API enabled
- The Umbraco instance must have the hosted MCP server registered as an OAuth client (see [Umbraco Setup](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/umbraco-setup))

## Quick Start

### 1. Add the hosted package

```bash
npm install @umbraco-cms/mcp-hosted
```

### 2. Create a Worker entry point

The Worker entry point imports Wrangler virtual modules (`agents/mcp`, `@cloudflare/workers-oauth-provider`) directly and uses building blocks from this package.

```typescript
// src/worker.ts
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import {
  createDefaultHandler,
  createWorkerExport,
  createPerRequestServer,
  getServerOptions,
  type HostedMcpEnv,
  type AuthProps,
  createSiteRoutingApiHandler,
} from "@umbraco-cms/mcp-hosted";
import myCollection from "./tools/my-collection/index.js";
import { allModes, allModeNames, allSliceNames } from "./config/index.js";

const options = {
  name: "my-umbraco-mcp",
  version: "1.0.0",
  collections: [myCollection],
  modeRegistry: allModes,
  allModeNames,
  allSliceNames,
};

const serverOptions = getServerOptions(options);

export class UmbracoMcpAgent extends McpAgent<HostedMcpEnv, unknown, AuthProps> {
  server: McpServer | undefined;
  async init() {
    this.server = await createPerRequestServer(serverOptions, this.env, this.props);
  }
}

const provider = new OAuthProvider({
  apiRoute: "/mcp",
  // Always wrap the agent: the wrapper ties each MCP session to the sign-in
  // that started it and sends a client back to sign-in when its Umbraco
  // session is gone.
  apiHandler: createSiteRoutingApiHandler(UmbracoMcpAgent.serve("/mcp", { binding: "MCP_AGENT" })),
  defaultHandler: createDefaultHandler(options),
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

export default createWorkerExport(provider, options);
```

### 3. Configure wrangler.toml

```toml
name = "my-umbraco-mcp"
main = "dist/worker.js"
compatibility_date = "2025-02-24"
compatibility_flags = ["nodejs_compat"]

[[kv_namespaces]]
binding = "OAUTH_KV"
id = "YOUR_KV_NAMESPACE_ID"

[durable_objects]
bindings = [
  { name = "MCP_AGENT", class_name = "UmbracoMcpAgent" }
]

[[migrations]]
tag = "v1"
new_sqlite_classes = ["UmbracoMcpAgent"]
```

> **Important**: Use `new_sqlite_classes` (not `new_classes`). The `agents` library requires SQLite-backed Durable Objects.

> **Important**: The default Durable Object binding name expected by `agents/mcp` is `MCP_OBJECT`. If you use a different name (e.g. `MCP_AGENT`), pass `{ binding: "MCP_AGENT" }` to `.serve()`.

### 4. Set secrets

```bash
# Single-site only (multi-site defines these per site in code)
wrangler secret put UMBRACO_BASE_URL
wrangler secret put UMBRACO_OAUTH_CLIENT_ID
wrangler secret put UMBRACO_OAUTH_CLIENT_SECRET

# Optional — only if tracing is enabled and you want tenant/login-session attribution
wrangler secret put TENANT_HASH_KEY        # openssl rand -hex 32

# Optional — only if login-session needs to rotate independently of tenant
wrangler secret put LOGIN_SESSION_HASH_KEY # openssl rand -hex 32
```

`COOKIE_ENCRYPTION_KEY` is no longer read by this package. Existing deployments can leave the secret in place or remove it.

#### Client registration

Dynamic client registration (`/register`, or `/at/<alias>/register` under site routing) is open to any caller. The Worker limits each request to 16 KB and does not limit how often a caller can register. To limit the rate, do it in front of the Worker, for example with a Cloudflare WAF rate limiting rule on the registration paths. Cloudflare's Workers Rate Limiting binding is approximate and did not hold a limit at the volume a registration endpoint sees, so this package does not use it.

`TENANT_HASH_KEY` keys the HMAC behind both the `umbraco.mcp.tenant` and
`umbraco.mcp.login_session` span attributes — omitting it disables both, not
just tenant. Without it, spans simply carry neither — the plaintext project
alias and the raw login token key are never emitted in their place. Keep the
key stable: changing it re-labels every tenant (and rotates every open
login's session id) from that point on.

`LOGIN_SESSION_HASH_KEY` is a separate, optional key for `login_session`
alone — set it only if you need to rotate that dimension's hash (e.g. after a
suspected leak) without also relabeling every tenant's historical span data.
Unset, it falls back to `TENANT_HASH_KEY`.

### 5. Create KV namespace

```bash
wrangler kv namespace create OAUTH_KV
# Update wrangler.toml with the returned namespace ID
```

### 6. Deploy

```bash
wrangler deploy
```

Your MCP server is now accessible at `https://my-umbraco-mcp.<your-subdomain>.workers.dev/`.

Having issues? See [Troubleshooting](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/troubleshooting).

## Routes

The Worker serves several routes:

| Path | Purpose |
|------|---------|
| `/` | MCP endpoint (Streamable HTTP) — browser visits show the landing page |
| `/authorize` | OAuth consent screen + redirect to Umbraco |
| `/callback` | Token exchange after Umbraco login |
| `/info` | Diagnostic JSON endpoint (dev-only, requires `ENABLE_INFO_ENDPOINT=true`) |

When a browser visits `/` (plain GET with no auth header), the landing page is served with basic server info so operators can verify the deployment is live. MCP clients connecting to `/` (POST, GET+SSE, or requests with auth) are routed to the MCP protocol handler. For multi-site deployments the landing page lists all configured sites. Custom landing page rendering is a [planned feature](../../docs/plans/hosted-mcp/custom-landing-page.md).

The `/info` endpoint returns JSON with available collections, modes, slices, and active config. It is gated behind the `ENABLE_INFO_ENDPOINT` environment variable and returns 404 when not enabled. Add `ENABLE_INFO_ENDPOINT=true` to `.dev.vars` for local development.

## Features

### Consent Screen with Tool Selection

Enable tool selection on the consent screen so users can choose which tool modes they want:

```typescript
const options = {
  name: "my-umbraco-mcp",
  version: "1.0.0",
  collections: [myCollection],
  modeRegistry: allModes,
  allModeNames,
  allSliceNames,
  enableConsentToolSelection: true, // Shows mode checkboxes + read-only toggle
};
```

See [Architecture - Three-Tier Configuration](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/architecture#three-tier-configuration) for how admin, operator, and user configurations interact.

### Multi-Site Support

A single Worker can serve multiple Umbraco instances. All sites share a single MCP endpoint (`/`) — site selection happens during authorization via the consent screen's site picker.

See [Multi-Site Deployments](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/multi-site) for setup instructions, route structure, and security details.

### Behind a router

A router Worker can give one address to several MCP Workers, for example one per Umbraco major. The router and the Workers behind it share one login store, while each Worker can keep its own address and store during the move. A login only works on the address it was issued for, so the request's host picks the store:

```toml
# The router's login store, shared by the router and every Worker behind it
[[kv_namespaces]]
binding = "OAUTH_KV_SHARED"
id = "ROUTER_KV_NAMESPACE_ID"

[vars]
# Comma-separated router hostnames (as in URL.host)
ROUTER_HOSTS = "cms.editor.mcp.example.com"
```

Requests on a `ROUTER_HOSTS` host use `OAUTH_KV_SHARED`, and every other request uses `OAUTH_KV`, so direct connectors keep working. The MCP session uses the same store as the request that started it, including for Umbraco token refreshes. A router host with no `OAUTH_KV_SHARED` binding gets a 500 rather than falling back to the Worker's own store. With `ROUTER_HOSTS` unset, nothing changes.

Behind a router, `registerChainedTools` registers nothing: the router's CMS editor Worker already serves the CMS tools, so a product Worker that chained them too would list each one twice. The same Worker on its own address still chains them. To skip loading the chained server's collections as well, check `isRouterSession(this.props)` before loading them.

Every Worker behind a router reads the same login records with its own bundled copy of `@cloudflare/workers-oauth-provider` (a peer dependency of this package, `^0.8.0`). The router records its version in the shared store with `writeOAuthProviderMarker(env.OAUTH_KV_SHARED, "<router name>")`. On router requests, each Worker compares its own version with that marker, reading it at most once every five minutes, and logs a warning on every request while they can't share records (a different major, or for 0.x a different minor). The warning names the Worker and both versions. It never blocks a request. Until a router writes the marker, Workers skip the check.

This needs `createWorkerExport` and `createSiteRoutingApiHandler`: the first picks the store for the request, and the second tells the MCP session which store it is.

### E2E testing helpers (MCP Inspector)

`@umbraco-cms/mcp-hosted/testing` also exports Playwright helpers (`startInspector`, `connectInspector`, `getToolNames`, ...) that drive the MCP Inspector. `startInspector` runs `npx @modelcontextprotocol/inspector@1.0.1`; `SUPPORTED_INSPECTOR_VERSION` and `INSPECTOR_PACKAGE` expose the pin. 1.0.1 is the release the helpers are verified against: 2.x never prints its "up and running" line and 1.0.7 loses its proxy settings after the OAuth callback. Newer Inspector releases (1.0.7, 2.x) are not supported.

### Session isolation check

A Cloudflare isolate can host several Durable Objects (MCP sessions) of the same class, and they share module scope. Per-session values (tokens, clients, token keys, server references) must therefore come from the SDK's per-request accessors (`UmbracoManagementClient`, `getApiClient()`, `getServerRef()`, `getSessionUmbracoAuth()`), never from a module-level variable.

`@umbraco-cms/mcp-hosted/testing` checks this against your real tools. It starts sessions through `createPerRequestServer`, runs your `init()` work for each, and calls the tools you list from each session. In one phase a new session starts and runs the same tool to completion while the first session's call is paused at each of its I/O points in turn (Umbraco requests and KV reads), so state written at the start of a call and read after any `await` is caught too. Violations carry `pausePoint`; `toolsWithoutMidCallCheck` lists tools where no call was ever paused, `toolsOverPausePointCap` tools with more points than `maxPausePoints` (default 20, which `assertSessionIsolation` rejects), and `unreachedPausePoints` points a repeated call never reached (e.g. a cached token skipped a KV read). It fails if any Umbraco request carries another session's site or token, or if an elicitation or logging message reaches another session's client:

```ts
import { assertSessionIsolation } from "@umbraco-cms/mcp-hosted/testing";

it("keeps sessions isolated", async () => {
  await assertSessionIsolation(serverOptions, {
    toolCalls: [{ name: "get-page", arguments: { id: "00000000-0000-0000-0000-000000000001" } }],
    // Everything your Durable Object's init() does after createPerRequestServer
    // (hosted code shouldn't need setServerRef: the SDK carries the server per request).
    init: ({ server }) => registerInProcessChainedServer(server),
  });
});
```

Nothing leaves the test process: `fetch` is stubbed for the duration and the fake Umbraco answers every request. List tools with arguments that make them call Umbraco. A listed tool that makes no Umbraco request fails the check, because it proves nothing. Requests to hosts that aren't a session's site and carry no session token (a media-from-URL fetch) are ignored; pass `isUmbracoRequest` to change that.

Other options: `exerciseRefresh` (near-expiry tokens, a fake rotating token endpoint and a 401 on each call's first request), `sessionOverrides` (per-session `props`/`env`, e.g. `consentChoices.siteId`) and `respond` (your own fake Umbraco responses).

Not covered: telemetry isolation. Pass `HostedMcpServerOptions` through `getServerOptions()` first, since the check takes the `CreateServerOptions` it returns.

## Documentation

Full documentation lives on [docs.umbraco.com](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp).

**Getting Started** (read in order):
1. [Umbraco Setup](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/umbraco-setup) — Register the Worker as an OAuth client (one-time)
2. [Deployment](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/deployment) — Deploy, set secrets, verify the connection

**Guides**:
3. [Customization](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/customization) — Consent screen tool selection, branding, and custom rendering
4. [Multi-Site Deployments](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/multi-site) — Serve multiple Umbraco instances from one Worker

**Understanding the System**:
5. [Architecture](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/architecture) — Auth flow, three-tier config, component diagram (start here)
6. [Security](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/security) — Token isolation, token lifecycle, PKCE, MCP spec compliance

**Reference**:
7. [API Reference](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/api-reference) — All exports, types, and interfaces
8. [Troubleshooting](https://docs.umbraco.com/umbraco-in-ai/mcp/base-mcp/hosted-mcp/troubleshooting) — Common errors and fixes

**Roadmap**: See [docs/plans/hosted-mcp/](../../docs/plans/hosted-mcp/) for planned features.
