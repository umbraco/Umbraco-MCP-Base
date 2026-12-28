/**
 * Hosted Input-Schema Rejection Span Tests
 *
 * `createPerRequestServer` installs `useInputValidationTelemetry` with the
 * request's prepared telemetry, so a call the MCP SDK rejects against a tool's
 * input schema — which never reaches the tool's own decorators — still yields
 * one `tools/call` span carrying tenant and region. Chained tools, registered
 * on the same server afterwards, are covered by the same install
 * (`registerChainedTools` calls the helper again, which is a no-op).
 */

import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  setTelemetryAdapter,
  clearTelemetryAdapter,
  clearToolCollections,
  resetRequireRequestContext,
  TelemetryAttributes,
  jsonSchemaObjectToZodObject,
  useInputValidationTelemetry,
  type ToolCollectionExport,
} from "@umbraco-cms/mcp-server-sdk";
import type { HostedMcpEnv } from "../../types/env.js";
import type { AuthProps, ConsentChoices } from "../../types/auth.js";

interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
}

let spans: RecordedSpan[] = [];

const env = {
  UMBRACO_BASE_URL: "https://example.com",
  UMBRACO_OAUTH_CLIENT_ID: "test-client",
  COOKIE_ENCRYPTION_KEY: "0".repeat(64),
  TENANT_HASH_KEY: "tenant-hash-key",
  OAUTH_KV: {
    // A plaintext entry from before encryption at rest (legacy key only).
    get: async (key: string) =>
      key.startsWith("umbraco_token:")
        ? JSON.stringify({ tokens: { access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000 } })
        : null,
    put: async () => undefined,
    delete: async () => undefined,
  },
} as unknown as HostedMcpEnv;

const baseProps: AuthProps = {
  userId: "user-1",
  userName: "Test User",
  umbracoTokenKey: "token-key",
};

const siteProps: AuthProps = {
  ...baseProps,
  consentChoices: { siteId: "my-site", region: "euwest01" } as ConsentChoices,
};

const collection: ToolCollectionExport = {
  metadata: { name: "blocks", displayName: "Blocks", description: "Blocks" },
  tools: () => [
    {
      name: "add-block",
      description: "Adds a block",
      slices: ["create"],
      inputSchema: { values: z.array(z.string()).min(1) },
      handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    },
  ],
};

const options = {
  name: "test-server",
  version: "9.9.9",
  collections: [collection],
  modeRegistry: [],
  allModeNames: [],
  allSliceNames: [],
};

async function connect(server: McpServer) {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function rejections(): RecordedSpan[] {
  return spans.filter((s) => s.attributes[TelemetryAttributes.OUTCOME] === "input_validation_error");
}

describe("input_validation_error spans on a hosted server", () => {
  const originalFetch = globalThis.fetch;
  let logSpy: ReturnType<typeof jest.spyOn>;
  let warnSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    spans = [];
    setTelemetryAdapter({
      startSpan: (name, attributes, fn) => {
        const recorded: RecordedSpan = { name, attributes: { ...attributes } };
        spans.push(recorded);
        return fn({
          setAttribute(key, value) {
            recorded.attributes[key] = value;
          },
        });
      },
    });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ version: "17.0.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    clearTelemetryAdapter();
    clearToolCollections();
    resetRequireRequestContext();
    globalThis.fetch = originalFetch;
  });

  async function rejectOnce(props: AuthProps, configure?: (server: McpServer) => void, toolName = "add-block") {
    const { createPerRequestServer } = await import("../../server/create-server.js");
    const server = await createPerRequestServer(options, env, props);
    configure?.(server);
    const client = await connect(server);
    try {
      return await client.callTool({ name: toolName, arguments: { values: [] } });
    } finally {
      await client.close();
      await server.close();
    }
  }

  it("carries tenant and region when the request has them", async () => {
    const result = await rejectOnce(siteProps);

    expect(result.isError).toBe(true);
    expect(rejections()).toHaveLength(1);
    const { name, attributes } = rejections()[0];
    expect(name).toBe("tools/call add-block");
    expect(attributes[TelemetryAttributes.REGION]).toBe("euwest01");
    expect(attributes[TelemetryAttributes.TENANT]).toMatch(/^[0-9a-f]{64}$/);
    expect(attributes[TelemetryAttributes.TENANT]).not.toBe("my-site");
    expect(attributes[TelemetryAttributes.COLLECTION]).toBe("blocks");
    expect(attributes[TelemetryAttributes.ERROR_TITLE]).toBe("values: too_small");
  });

  it("still emits the span without tenant or region when the request has neither", async () => {
    await rejectOnce(baseProps);

    expect(rejections()).toHaveLength(1);
    const { attributes } = rejections()[0];
    expect(attributes[TelemetryAttributes.GEN_AI_TOOL_NAME]).toBe("add-block");
    expect(attributes[TelemetryAttributes.COLLECTION]).toBe("blocks");
    expect(attributes).not.toHaveProperty(TelemetryAttributes.TENANT);
    expect(attributes).not.toHaveProperty(TelemetryAttributes.REGION);
  });

  it("covers a chained tool registered afterwards, once, with the request's tenant and region", async () => {
    // What `registerChainedTools` does on the same server: register a tool
    // whose schema comes from the chained server's JSON Schema, then call the
    // helper again (no requestTelemetry), which must not double-wrap.
    await rejectOnce(
      siteProps,
      (server) => {
        server.registerTool(
          "cms_add-thing",
          {
            description: "[Proxied from cms] Adds a thing",
            inputSchema: jsonSchemaObjectToZodObject({
              type: "object",
              properties: { values: { type: "array", items: { type: "string" }, minItems: 1 } },
              required: ["values"],
            }),
          },
          async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
        );
        useInputValidationTelemetry(server);
      },
      "cms_add-thing",
    );

    expect(rejections()).toHaveLength(1);
    const { name, attributes } = rejections()[0];
    expect(name).toBe("tools/call cms_add-thing");
    expect(attributes[TelemetryAttributes.REGION]).toBe("euwest01");
    expect(attributes[TelemetryAttributes.TENANT]).toMatch(/^[0-9a-f]{64}$/);
  });
});
