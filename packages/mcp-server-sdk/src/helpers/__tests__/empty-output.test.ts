/**
 * Empty Output Schema Tests
 *
 * A void tool (no response body) declares `outputSchema: emptyOutputShape`
 * and calls plain `executeVoidApiCall`; `withEmptyOutput` (part of
 * `withStandardDecorators`) adds `structuredContent: {}` on success so the
 * MCP SDK's output validation passes.
 */

import { jest, describe, it, expect } from "@jest/globals";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AnyToolDefinition } from "../../types/tool-definition.js";
import { emptyOutputSchema, emptyOutputShape, isEmptyOutputSchema, withEmptyOutput } from "../empty-output.js";
import { createToolResult, createToolResultError } from "../tool-result.js";
import { callTool, testTool } from "./tool-harness.js";

describe("emptyOutputShape", () => {
  it("is the shape of z.object({})", () => {
    expect(emptyOutputShape).toEqual({});
    expect(emptyOutputSchema.parse({})).toEqual({});
  });
});

describe("isEmptyOutputSchema", () => {
  it.each([
    ["emptyOutputShape", emptyOutputShape],
    ["a {} literal", {}],
    ["emptyOutputSchema", emptyOutputSchema],
    ["z.object({})", z.object({})],
  ])("is true for %s", (_label, schema) => {
    expect(isEmptyOutputSchema(schema)).toBe(true);
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["a non-empty shape", { id: z.string() }],
    ["a non-empty z.object", z.object({ id: z.string() })],
    ["a non-object Zod schema", z.string()],
    ["an array", []],
  ])("is false for %s", (_label, schema) => {
    expect(isEmptyOutputSchema(schema)).toBe(false);
  });
});

describe("withEmptyOutput", () => {
  it("adds structuredContent: {} to a successful result, leaving content unchanged", async () => {
    const tool = withEmptyOutput(testTool({ outputSchema: emptyOutputShape, handler: async () => createToolResult() }));
    const result = await callTool(tool);
    expect(result.structuredContent).toEqual({});
    expect(result.content).toEqual([{ type: "text", text: "" }]);
  });

  it("works for a z.object({}) outputSchema", async () => {
    const tool = withEmptyOutput(testTool({ outputSchema: z.object({}), handler: async () => createToolResult() }));
    expect((await callTool(tool)).structuredContent).toEqual({});
  });

  it("leaves error results alone", async () => {
    const error = createToolResultError({ status: 404, title: "Not Found" });
    const tool = withEmptyOutput(testTool({ outputSchema: emptyOutputShape, handler: async () => error }));
    const result = await callTool(tool);
    expect(result.isError).toBe(true);
    expect(result).not.toHaveProperty("structuredContent");
  });

  it("keeps structuredContent the handler already set", async () => {
    const tool = withEmptyOutput(
      testTool({ outputSchema: emptyOutputShape, handler: async () => ({ content: [], structuredContent: { kept: true } }) })
    );
    expect((await callTool(tool)).structuredContent).toEqual({ kept: true });
  });

  it("passes an explicit structuredContent: null through unchanged", async () => {
    const tool = withEmptyOutput(
      testTool({ outputSchema: emptyOutputShape, handler: async () => ({ content: [], structuredContent: null }) })
    );
    expect((await callTool(tool)).structuredContent).toBeNull();
  });

  it("returns a tool without an outputSchema unchanged", () => {
    const tool = testTool({ handler: async () => createToolResult() });
    expect(withEmptyOutput(tool)).toBe(tool);
  });

  it("returns a tool with a non-empty outputSchema unchanged", () => {
    const tool = testTool({ outputSchema: { id: z.string() } });
    expect(withEmptyOutput(tool)).toBe(tool);
  });

  it("forwards the handler's arguments", async () => {
    const handler = jest.fn(async (..._params: unknown[]) => createToolResult());
    const tool = withEmptyOutput(testTool({ outputSchema: emptyOutputShape, handler }));
    await callTool(tool, { id: "x" }, { extra: true });
    expect(handler).toHaveBeenCalledWith({ id: "x" }, { extra: true });
  });
});

describe("void tool with emptyOutputShape over MCP", () => {
  // Fresh modules per test so dry-run state, the API client and the
  // decorators all share one copy of each module.
  async function setup() {
    jest.resetModules();
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const dryRun = await import("../dry-run.js");
    const decorators = await import("../tool-decorators.js");
    const api = await import("../api-call-helpers.js");
    const emptyOutput = await import("../empty-output.js");

    let status = 204;
    api.configureApiClient(() => ({
      deleteThing: async () => ({
        status,
        statusText: status === 204 ? "No Content" : "Not Found",
        data: status === 204 ? undefined : { status, title: "Not Found", detail: "No such thing" },
      }),
    }));

    const voidHandler = async () =>
      api.executeVoidApiCall((client: { deleteThing: () => Promise<never> }) => client.deleteThing());

    const voidTool = (outputSchema?: unknown): AnyToolDefinition =>
      ({
        name: "delete-thing",
        description: "Deletes a thing",
        inputSchema: { id: z.string() },
        ...(outputSchema ? { outputSchema } : {}),
        slices: ["delete"],
        annotations: { destructiveHint: true },
        handler: voidHandler,
      }) as AnyToolDefinition;

    // Registers like the template and hosted server do.
    async function connect(tool: AnyToolDefinition) {
      const server = new McpServer({ name: "test-server", version: "1.0.0" });
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: dryRun.getRegisteredOutputSchema(tool),
          annotations: tool.annotations,
        },
        tool.handler
      );
      const client = new Client({ name: "test-client", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const call = async () =>
        (await client.callTool({ name: tool.name, arguments: { id: "1" } })) as CallToolResult;
      return { client, call, close: async () => { await client.close(); await server.close(); } };
    }

    return {
      ...dryRun,
      ...decorators,
      emptyOutputShape: emptyOutput.emptyOutputShape,
      voidTool,
      connect,
      setStatus: (s: number) => { status = s; },
    };
  }

  it("fails MCP output validation without the decorator (the problem this fixes)", async () => {
    const s = await setup();
    s.configureDryRunMode(false);
    const { call, close } = await s.connect(s.withErrorHandling(s.voidTool(s.emptyOutputShape)));
    try {
      const result = await call();
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/no structured content/i);
    } finally {
      await close();
    }
  });

  it("passes MCP output validation on success via withStandardDecorators", async () => {
    const s = await setup();
    s.configureDryRunMode(false);
    const { client, call, close } = await s.connect(s.withStandardDecorators(s.voidTool(s.emptyOutputShape)));
    try {
      const { tools } = await client.listTools();
      expect(tools[0].outputSchema).toMatchObject({ type: "object", properties: {} });

      const result = await call();
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({});
      expect(result.content).toEqual([{ type: "text", text: "" }]);
    } finally {
      await close();
    }
  });

  it("returns an unchanged error result (no structuredContent) when the API call fails", async () => {
    const s = await setup();
    s.configureDryRunMode(false);
    s.setStatus(404);
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    const { call, close } = await s.connect(s.withStandardDecorators(s.voidTool(s.emptyOutputShape)));
    try {
      const result = await call();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ status: 404 });
    } finally {
      consoleError.mockRestore();
      await close();
    }
  });

  it("leaves a void tool without an outputSchema unchanged", async () => {
    const s = await setup();
    s.configureDryRunMode(false);
    const { client, call, close } = await s.connect(s.withStandardDecorators(s.voidTool()));
    try {
      const { tools } = await client.listTools();
      expect(tools[0].outputSchema).toBeUndefined();

      const result = await call();
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toBeUndefined();
      expect(result.content).toEqual([{ type: "text", text: "" }]);
    } finally {
      await close();
    }
  });

  it("returns the dry-run preview and drops the empty outputSchema while dry-run is on", async () => {
    const s = await setup();
    const tool = s.withStandardDecorators(s.voidTool(s.emptyOutputShape));
    s.configureDryRunMode(true);
    expect(s.getRegisteredOutputSchema(tool)).toBeUndefined();

    const { client, call, close } = await s.connect(tool);
    try {
      const { tools } = await client.listTools();
      expect(tools[0].outputSchema).toBeUndefined();

      const result = await call();
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ dryRun: true, toolName: "delete-thing" });
    } finally {
      await close();
    }
  });
});
