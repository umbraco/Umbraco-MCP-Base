/**
 * Smoke chained host: an MCP built on this repo's packages that proxies the
 * Editor MCP, which chains mcp-dev in-process.
 *
 *   client → this host (own tool `host-ping`)
 *          → Editor MCP, proxied (`registerChainedTools`, tools named `editor--*`)
 *          → mcp-dev, in-process `cms` (`registerCmsChainedServer`) → Umbraco
 *
 * This is the setup a partner builds on `@umbraco-cms/mcp-hosted`
 * (Umbraco-CMS-MCP-Editor#485). `chained-check.mjs` checks it end to end.
 *
 * `__CONSENT_SELECTION__` is set at deploy time (`--define`), so the same
 * build covers consent tool selection on and off.
 */
import { z } from "zod";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import {
  createDefaultHandler,
  createSiteRoutingApiHandler,
  createWorkerExport,
  createPerRequestServer,
  getServerOptions,
  registerChainedTools,
  type ChainedServerConsentConfig,
  type HostedMcpEnv,
  type HostedMcpServerOptions,
  type AuthProps,
} from "@umbraco-cms/mcp-hosted";
import { umbracoCloudSiteRouting } from "@umbraco-cms/mcp-hosted/cloud";
import {
  createToolResult,
  withStandardDecorators,
  type ToolCollectionExport,
  type ToolDefinition,
  type ToolModeDefinition,
} from "@umbraco-cms/mcp-server-sdk";
import * as editor from "@umbraco-cms/mcp-editor/collections";

declare const __CONSENT_SELECTION__: boolean;

// --- The host's own tool -----------------------------------------------------
const pingOutput = z.object({ ok: z.boolean(), server: z.string() });
const pingTool: ToolDefinition<Record<string, never>, typeof pingOutput> = {
  name: "host-ping",
  description: "Smoke chained host: its own tool, served alongside the proxied Editor tools.",
  inputSchema: {},
  outputSchema: pingOutput,
  slices: ["read"],
  annotations: { readOnlyHint: true },
  handler: async () => createToolResult({ ok: true, server: "mcp-smoke-chained-host" }),
};
const hostCollection: ToolCollectionExport = {
  metadata: { name: "host", displayName: "Host", description: "The host's own tools" },
  tools: () => [withStandardDecorators(pingTool)],
};
const hostModes: ToolModeDefinition[] = [
  { name: "host", displayName: "Host", description: "The host's own tools", collections: ["host"] },
];

// --- The Editor, proxied -----------------------------------------------------
const editorChained: ChainedServerConsentConfig = {
  name: "editor",
  displayName: "Umbraco Editor",
  collections: editor.collections,
  modeRegistry: editor.allModes,
  allModeNames: editor.allModeNames,
  allSliceNames: editor.allSliceNames,
};

const options: HostedMcpServerOptions = {
  name: "umbraco-cms-editor-mcp-hosted",
  version: "0.0.0-smoke-chained-host",
  instructions: "Smoke chained host: proxies the Umbraco Editor MCP, which chains the Developer MCP.",
  collections: [hostCollection],
  modeRegistry: hostModes,
  allModeNames: ["host"],
  allSliceNames: ["read", "other"],
  enableConsentToolSelection: __CONSENT_SELECTION__,
  chainedServers: [editorChained],
  siteRouting: umbracoCloudSiteRouting({ oauthClientId: "umbraco-cms-editor-mcp-hosted" }),
};

const serverOptions = getServerOptions(options);

export class UmbracoMcpAgent extends McpAgent<HostedMcpEnv, unknown, AuthProps> {
  server!: McpServer;

  async init() {
    this.server = await createPerRequestServer(serverOptions, this.env, this.props!);
    // The Editor's own client manager needs its in-process `cms` server.
    await editor.registerCmsChainedServer();
    const n = await registerChainedTools({
      server: this.server,
      env: this.env,
      props: this.props!,
      chainedServer: editorChained,
    });
    console.log(`[smoke-chained-host] proxied ${n} editor tools`);
  }
}

const provider = new OAuthProvider({
  apiRoute: ["/mcp", "/at/"],
  apiHandler: createSiteRoutingApiHandler(UmbracoMcpAgent.serve("/mcp", { binding: "MCP_AGENT" })),
  defaultHandler: createDefaultHandler(options),
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  allowPlainPKCE: false,
  clientRegistrationTTL: undefined,
});

export default createWorkerExport(provider, options);
