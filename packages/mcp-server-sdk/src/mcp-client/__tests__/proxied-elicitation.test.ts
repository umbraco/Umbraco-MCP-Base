/**
 * Elicitation from a proxied in-process tool, over Streamable HTTP.
 *
 * A host proxies a chained server's tool (`createProxyHandler`), and the
 * chained handler asks for approval (`requestApproval`). The prompt must be
 * sent as part of the outer tools/call so the Streamable HTTP transport can
 * route it to the client. With the in-process connection's own request id
 * ("in-process") the transport has no stream for it and throws
 * "No connection established for request ID: in-process"
 * (Umbraco-CMS-MCP-Editor#485). InMemoryTransport ignores `relatedRequestId`,
 * so this uses the web-standard Streamable HTTP transport, wired to the client
 * through a fetch function instead of a socket.
 */

import { describe, it, expect, afterEach } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ElicitRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createMcpClientManager } from "../manager.js";
import { createProxyHandler } from "../proxy.js";
import { requestApproval } from "../../widgets/request-approval.js";
import { runWithRequestContext } from "../../request-context/async-request-context.js";
import type { ToolCollectionExport } from "../../types/tool-collection.js";
import type { AnyToolDefinition } from "../../types/tool-definition.js";

type ElicitAction = "accept" | "decline";

const deleteThing: AnyToolDefinition = {
  name: "delete-thing",
  description: "Deletes a thing after approval",
  slices: ["delete"],
  inputSchema: { id: z.string() },
  handler: async (_args: unknown, extra: unknown) => {
    const approved = await requestApproval(extra as { requestId?: string | number }, "Delete the thing?");
    return { content: [{ type: "text" as const, text: approved ? "deleted" : "declined" }] };
  },
};

const chainedCollection: ToolCollectionExport = {
  metadata: { name: "things", displayName: "Things", description: "" },
  tools: () => [deleteThing],
};

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function connectHostWithProxiedTool(action: ElicitAction) {
  const manager = createMcpClientManager();
  manager.registerServer({
    transport: "in-process",
    name: "chained",
    collections: [chainedCollection],
    proxyTools: true,
  });
  const proxy = createProxyHandler(manager, "chained", "delete-thing");

  const host = new McpServer({ name: "host", version: "1.0.0" });
  host.registerTool(
    "chained--delete-thing",
    { description: "Proxied delete", inputSchema: { id: z.string() } },
    // The hosted wrapper enters the per-request store with this session's
    // server; requestApproval reads it through getServerRef().
    async (args, extra) =>
      (await runWithRequestContext({ server: host.server }, () => proxy(args, extra))) as CallToolResult,
  );

  const serverTransport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await host.connect(serverTransport);

  const prompts: string[] = [];
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { capabilities: { elicitation: { form: {} } } },
  );
  client.setRequestHandler(ElicitRequestSchema, async (request) => {
    prompts.push(request.params.message);
    return { action };
  });
  const clientTransport = new StreamableHTTPClientTransport(new URL("http://host.test/mcp"), {
    fetch: (url, init) => serverTransport.handleRequest(new Request(url, init)),
  });
  await client.connect(clientTransport);

  closers.push(async () => {
    await client.close();
    await host.close();
    await manager.disconnectAll();
  });
  return { client, prompts };
}

async function callDelete(client: Client): Promise<CallToolResult> {
  return (await client.request(
    { method: "tools/call", params: { name: "chained--delete-thing", arguments: { id: "1" } } },
    CallToolResultSchema,
  )) as CallToolResult;
}

describe("elicitation from a proxied in-process tool over Streamable HTTP", () => {
  it("reaches the client and runs the tool when the user accepts", async () => {
    const { client, prompts } = await connectHostWithProxiedTool("accept");

    const result = await callDelete(client);

    expect(prompts).toEqual(["Delete the thing?"]);
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "deleted" }]);
  });

  it("reaches the client and stops the tool when the user declines", async () => {
    const { client, prompts } = await connectHostWithProxiedTool("decline");

    const result = await callDelete(client);

    expect(prompts).toEqual(["Delete the thing?"]);
    expect(result.content).toEqual([{ type: "text", text: "declined" }]);
  });
});
