/**
 * Test Worker for Hosted Chained MCP E2E Tests
 *
 * Combines the template's example collections (main server) with the demo
 * chained MCP (in-process chaining) to test consent screen integration,
 * /info endpoint, and tool listing with chained servers.
 */

// Wrangler virtual modules
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

// Hosted MCP building blocks
import {
  createDefaultHandler,
  createWorkerExport,
  createPerRequestServer,
  registerChainedTools,
  getServerOptions,
  type HostedMcpEnv,
  type AuthProps,
  type ChainedServerConsentConfig,
  createSiteRoutingApiHandler,
} from "@umbraco-cms/mcp-hosted";

import { getExampleUmbracoAddOnAPI } from "../../../template/src/umbraco-api/api/generated/exampleApi.js";

// Main server collections (from template)
import { collections, allModes, allModeNames, allSliceNames } from "../../../template/src/collections.js";

// Demo chained MCP
import {
  collections as demoCollections,
  allModes as demoModes,
  allModeNames as demoModeNames,
  allSliceNames as demoSliceNames,
} from "../demo-chained-mcp/index.js";

// Demo chained server consent config
const demoChainedServer: ChainedServerConsentConfig = {
  name: "demo",
  displayName: "Demo Add-On",
  modeRegistry: demoModes,
  collections: demoCollections,
  allModeNames: demoModeNames,
  allSliceNames: demoSliceNames,
};

// ============================================================================
// Server Configuration
// ============================================================================

const options = {
  name: "my-umbraco-mcp-chained",
  version: "1.0.0",
  collections,
  modeRegistry: allModes,
  allModeNames,
  allSliceNames,
  chainedServers: [demoChainedServer],
  // Required for hosted servers: the API client is carried per session, not in a module global
  clientFactory: () => getExampleUmbracoAddOnAPI(),
  authOptions: { showReauthButton: true },
};

const serverOptions = getServerOptions(options);

// ============================================================================
// McpAgent Durable Object
// ============================================================================

export class UmbracoMcpAgent extends McpAgent<HostedMcpEnv, unknown, AuthProps> {
  server!: McpServer;

  async init() {
    // Create the main server with template tools
    this.server = await createPerRequestServer(
      serverOptions,
      this.env,
      this.props!,
    );

    // Register proxied demo tools via in-process chaining
    await registerChainedTools({
      server: this.server,
      env: this.env,
      props: this.props!,
      chainedServer: demoChainedServer,
      fetchUser: false,
    });
  }
}

// ============================================================================
// Worker Export
// ============================================================================

const provider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: createSiteRoutingApiHandler(
    UmbracoMcpAgent.serve("/mcp", { binding: "MCP_AGENT" }) as Parameters<typeof createSiteRoutingApiHandler>[0]
  ),
  defaultHandler: createDefaultHandler(options),
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  // Advertise and accept S256 only (the authorize handler also enforces it).
  allowPlainPKCE: false,
});

export default createWorkerExport(provider, options);
