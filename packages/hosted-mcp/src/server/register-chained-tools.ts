/**
 * Register Chained Tools Helper
 *
 * Encapsulates the full in-process chaining flow: fetch user, build filter
 * config from admin env + consent choices, create McpClientManager, discover
 * proxied tools, and register them on the MCP server.
 *
 * Replaces ~60 lines of boilerplate that was duplicated in every worker.ts.
 */

import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createMcpClientManager,
  discoverProxiedTools,
  createProxyHandler,
  useDraft202012ToolSchemas,
  useInputValidationTelemetry,
  jsonSchemaObjectToZodObject,
  runWithRequestContext,
  UMBRACO_VERSION_CONTEXT_KEY,
} from "@umbraco-cms/mcp-server-sdk";

import type { HostedMcpEnv } from "../types/env.js";
import type { AuthProps } from "../types/auth.js";
import type { ChainedServerConsentConfig } from "./worker-entry.js";
import { createFetchClientFromKV } from "../http/umbraco-fetch-client.js";
import { loadWorkerConfig } from "../config/worker-config.js";
import { isRouterSession } from "../auth/login-store.js";
import { resolveChainedFilter } from "./chained-filter.js";
import { fetchCurrentUser } from "./current-user.js";
import {
  getServerSessionContext,
  getServerAdminConfig,
  withRequestSessionContext,
} from "./create-server.js";

/**
 * Options for registering chained tools from another MCP server.
 */
export interface RegisterChainedToolsOptions {
  /** The MCP server to register proxied tools on */
  server: McpServer;
  /** Cloudflare Worker environment bindings */
  env: HostedMcpEnv;
  /** Auth props from the OAuthProvider (per-request, user-specific) */
  props: AuthProps;
  /** Chained server config (from consent screen integration) with optional client factory */
  chainedServer: ChainedServerConsentConfig & {
    /** Factory for the chained server's API client (e.g., `() => CmsClient.getClient()`) */
    clientFactory?: () => unknown;
    /**
     * Reject a call to a chained tool that has an argument key the tool's
     * input schema doesn't declare, instead of dropping the key and running
     * the tool. See `McpInProcessServerConfig.strictToolArguments`.
     * @default false
     */
    strictToolArguments?: boolean;
  };
  /**
   * Whether to fetch the current user for per-user tool filtering.
   * Set to false for test workers that don't have real Umbraco tokens.
   * @default true
   */
  fetchUser?: boolean;
}

/**
 * Registers proxied tools from a chained MCP server onto the main server.
 *
 * This helper encapsulates the full chaining flow:
 * 1. Optionally fetch the current user via `createFetchClientFromKV`
 * 2. Build filter config from admin env vars + user consent choices
 * 3. Expand consent mode selections to collections
 * 4. Handle `["__none__"]` sentinel when no chained modes selected
 * 5. Create `McpClientManager` and register in-process server
 * 6. Discover and register each proxied tool, converting its real JSON
 *    Schema parameters into a Zod schema so the calling client knows what
 *    arguments it can send
 *
 * Wrapped in try/catch — logs errors but doesn't crash the main server.
 *
 * Registers nothing for a session started through a router host
 * (`props.viaRouter`, see `auth/login-store.ts`). Behind a router the CMS
 * editor Worker already serves the CMS tools, so a product Worker that also
 * chained them would list every CMS tool twice. Called on its own address,
 * the same Worker still chains them.
 *
 * @returns Number of proxied tools registered (0 on error, no tools, or a router session)
 */
export async function registerChainedTools(
  options: RegisterChainedToolsOptions,
): Promise<number> {
  const { server, env, props, chainedServer, fetchUser = true } = options;

  if (isRouterSession(props)) {
    console.log(`[mcp-hosted] router session: not chaining ${chainedServer.name} tools`);
    return 0;
  }

  // Only sessions on the Worker's own address get here, so `env` already has
  // the right login store (the Worker's own).
  try {
    // Fetch the real authenticated user for chained tool filtering. When the
    // user can't be fetched, tools see a user with no sections or groups (as
    // on the main server), so tools that gate on permissions stay hidden.
    let currentUser: Record<string, unknown> = {};
    if (fetchUser) {
      const fetchClient = await createFetchClientFromKV(env, props.umbracoTokenKey);
      currentUser = fetchClient
        ? await fetchCurrentUser(fetchClient)
        : { allowedSections: [], userGroupIds: [] };
    }

    // The admin boundary for this session: env config plus the resolved
    // site's overrides, exactly as the main server uses (falls back to the
    // env config for a server `createPerRequestServer` didn't build), then
    // narrowed by the user's consent choices.
    const serverName = chainedServer.name;
    const manager = createMcpClientManager({
      filterConfig: resolveChainedFilter(
        getServerAdminConfig(server) ?? loadWorkerConfig(env),
        props.consentChoices,
        chainedServer,
      ),
    });

    manager.registerServer({
      transport: "in-process",
      name: serverName,
      collections: chainedServer.collections,
      modeRegistry: chainedServer.modeRegistry,
      allModeNames: chainedServer.allModeNames,
      allSliceNames: chainedServer.allSliceNames,
      proxyTools: true,
      user: currentUser,
      clientFactory: chainedServer.clientFactory,
      strictToolArguments: chainedServer.strictToolArguments,
    });

    // The session's per-request store values `createPerRequestServer` built
    // for this server. Each proxied handler runs inside that store, so the
    // chained handler's API calls go out through *this* session's transport
    // (and the chained server's `clientFactory`, when it has one, is scoped
    // to the call by `InProcessConnection`).
    const session = getServerSessionContext(server);

    // Discover and register proxied tools. Discovery runs with the connected
    // Umbraco version in the store so a collection that gates tools on it
    // (`collection.tools(user, { umbracoVersion })`) lists them here; outside
    // the store they would be filtered as if the site were the oldest.
    const umbracoVersion = session?.[UMBRACO_VERSION_CONTEXT_KEY];
    const proxiedTools = await runWithRequestContext(
      umbracoVersion ? { [UMBRACO_VERSION_CONTEXT_KEY]: umbracoVersion } : {},
      () => discoverProxiedTools(manager),
    );

    for (const pt of proxiedTools) {
      const handler = createProxyHandler(
        manager,
        pt.serverName,
        pt.originalTool.name,
      );
      server.registerTool(
        pt.prefixedName,
        {
          description: `[Proxied from ${pt.serverName}] ${pt.originalTool.description || "No description"}`,
          inputSchema: jsonSchemaObjectToZodObject(pt.originalTool.inputSchema),
          // Note: outputSchema from chained tools is raw JSON Schema (not Zod),
          // which registerTool doesn't accept. Structured content passthrough
          // requires the MCP SDK to support raw JSON Schema for outputSchema,
          // or tools to define Zod outputSchema directly.
        },
        withRequestSessionContext(handler, session) as ToolCallback<ReturnType<typeof jsonSchemaObjectToZodObject>>,
      );
    }

    // Belt-and-suspenders alongside the call in createPerRequestServer:
    // covers the case where main-collection filtering left zero tools
    // registered (so that call was a no-op — the "tools" capability
    // didn't exist yet), but chained tools registered here bring the
    // total above zero. Safe to call more than once on the same server.
    useDraft202012ToolSchemas(server);
    // Chained tools' arguments are checked against the Zod schema built
    // above, by the MCP SDK, before the proxy runs. A no-op when
    // `createPerRequestServer` already instrumented this server (with the
    // request's tenant/region); covers a server it didn't build.
    useInputValidationTelemetry(server);

    return proxiedTools.length;
  } catch (error) {
    console.error(
      `Warning: Failed to discover proxied ${chainedServer.name} tools:`,
      error,
    );
    return 0;
  }
}
