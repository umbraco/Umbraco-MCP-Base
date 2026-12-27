/**
 * In-Process Connection Tests
 *
 * Tests the in-process MCP connection adapter.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InProcessConnection } from "../in-process-connection.js";
import type { ToolCollectionExport } from "../../types/tool-collection.js";
import type { AnyToolDefinition } from "../../types/tool-definition.js";
import {
  UMBRACO_VERSION_CONTEXT_KEY,
  getUmbracoVersion,
  isAtLeast,
} from "../../umbraco-version/request-context.js";
import { TELEMETRY_CONTEXT_KEY } from "../../telemetry/request-context.js";
import { setTelemetryAdapter, clearTelemetryAdapter } from "../../telemetry/adapter.js";
import { TelemetryAttributes } from "../../telemetry/attributes.js";
import {
  getActiveRequestContext,
  runWithRequestContext,
} from "../../request-context/async-request-context.js";

/** The parts of a listed JSON Schema these tests inspect. */
interface JsonSchema {
  $schema?: string;
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties?: unknown;
}

function createToolDef(
  overrides: Partial<AnyToolDefinition> &
    Pick<AnyToolDefinition, "name" | "description" | "slices" | "handler">,
): AnyToolDefinition {
  return overrides;
}

const echoCollection: ToolCollectionExport = {
  metadata: {
    name: "echo",
    displayName: "Echo Tools",
    description: "Simple echo tools for testing",
  },
  tools: () => [
    createToolDef({
      name: "echo",
      description: "Echoes a message back",
      inputSchema: { message: z.string() },
      slices: ["read"],
      handler: async (args: { message: string }) => ({
        content: [{ type: "text" as const, text: `Echo: ${args.message}` }],
      }),
    }),
    createToolDef({
      name: "add",
      description: "Adds two numbers",
      inputSchema: { a: z.number(), b: z.number() },
      slices: ["read"],
      handler: async (args: { a: number; b: number }) => ({
        content: [{ type: "text" as const, text: `Sum: ${args.a + args.b}` }],
      }),
    }),
  ],
};

const writeCollection: ToolCollectionExport = {
  metadata: {
    name: "write",
    displayName: "Write Tools",
    description: "Write tools for testing",
  },
  tools: () => [
    createToolDef({
      name: "save",
      description: "Saves data",
      inputSchema: { data: z.string() },
      slices: ["create"],
      handler: async (args: { data: string }) => ({
        content: [{ type: "text" as const, text: `Saved: ${args.data}` }],
      }),
    }),
  ],
};

describe("InProcessConnection", () => {
  it("should list tools from collections", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection],
    });

    const { tools } = await connection.listTools();
    expect(tools).toHaveLength(2);
    expect(tools.map((t) => t.name)).toContain("echo");
    expect(tools.map((t) => t.name)).toContain("add");
  });

  it("should return JSON Schema for inputSchema", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection],
    });

    const { tools } = await connection.listTools();
    const echoTool = tools.find((t) => t.name === "echo")!;

    expect(echoTool.inputSchema).toBeDefined();
    expect(echoTool.inputSchema!.type).toBe("object");
    expect(
      (echoTool.inputSchema!.properties as Record<string, unknown>)?.message,
    ).toBeDefined();
  });

  it("should call a tool and return results", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection],
    });

    const result = await connection.callTool("echo", { message: "hello" });
    expect(result.content[0].text).toBe("Echo: hello");
  });

  it("should call add tool with numeric args", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection],
    });

    const result = await connection.callTool("add", { a: 2, b: 3 });
    expect(result.content[0].text).toBe("Sum: 5");
  });

  it("should throw for unknown tool", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection],
    });

    await expect(connection.callTool("unknown", {})).rejects.toThrow(
      "Tool not found: unknown",
    );
  });

  it("should list tools from multiple collections", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection, writeCollection],
    });

    const { tools } = await connection.listTools();
    expect(tools).toHaveLength(3);
    expect(tools.map((t) => t.name)).toContain("save");
  });

  it("should filter tools by slice", async () => {
    const connection = new InProcessConnection(
      {
        transport: "in-process",
        name: "test",
        collections: [echoCollection, writeCollection],
      },
      { slices: ["read"] },
    );

    const { tools } = await connection.listTools();
    expect(tools).toHaveLength(2);
    expect(tools.map((t) => t.name)).not.toContain("save");
  });

  it("should filter tools by collection", async () => {
    const connection = new InProcessConnection(
      {
        transport: "in-process",
        name: "test",
        collections: [echoCollection, writeCollection],
      },
      { toolCollections: ["write"] },
    );

    const { tools } = await connection.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("save");
  });

  it("should filter tools by tool name", async () => {
    const connection = new InProcessConnection(
      {
        transport: "in-process",
        name: "test",
        collections: [echoCollection],
      },
      { tools: ["echo"] },
    );

    const { tools } = await connection.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("echo");
  });

  it("should pass user to collection.tools()", async () => {
    const userCollection: ToolCollectionExport = {
      metadata: {
        name: "user-tools",
        displayName: "User Tools",
        description: "Tools that depend on user context",
      },
      tools: (user: { role: string }) => {
        const tools: AnyToolDefinition[] = [
          createToolDef({
            name: "read-data",
            description: "Read data",
            slices: ["read"],
            handler: async () => ({
              content: [{ type: "text" as const, text: "data" }],
            }),
          }),
        ];
        if (user?.role === "admin") {
          tools.push(
            createToolDef({
              name: "admin-action",
              description: "Admin only",
              slices: ["create"],
              handler: async () => ({
                content: [{ type: "text" as const, text: "admin" }],
              }),
            }),
          );
        }
        return tools;
      },
    };

    const adminConnection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [userCollection],
      user: { role: "admin" },
    });

    const { tools: adminTools } = await adminConnection.listTools();
    expect(adminTools).toHaveLength(2);

    const regularConnection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [userCollection],
      user: { role: "viewer" },
    });

    const { tools: regularTools } = await regularConnection.listTools();
    expect(regularTools).toHaveLength(1);
  });

  it("should close without error", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [echoCollection],
    });

    await expect(connection.close()).resolves.toBeUndefined();
  });
});

describe("InProcessConnection filtering without a mode registry", () => {
  const readCollection: ToolCollectionExport = {
    metadata: { name: "reads", displayName: "Reads", description: "Read tools" },
    tools: () => [
      createToolDef({
        name: "get-thing",
        description: "Reads a thing",
        inputSchema: {},
        slices: ["read"],
        annotations: { readOnlyHint: true },
        handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
      }),
    ],
  };

  it("applies readOnly", async () => {
    const connection = new InProcessConnection(
      { transport: "in-process", name: "test", collections: [readCollection, writeCollection] },
      { readOnly: true },
    );

    const { tools } = await connection.listTools();
    expect(tools.map((t) => t.name)).toEqual(["get-thing"]);
  });

  it("applies excludeSlices", async () => {
    const connection = new InProcessConnection(
      { transport: "in-process", name: "test", collections: [readCollection, writeCollection] },
      { excludeSlices: ["create"] },
    );

    const { tools } = await connection.listTools();
    expect(tools.map((t) => t.name)).toEqual(["get-thing"]);
  });
});

describe("InProcessConnection inputSchema conversion", () => {
  const listSchema = async (inputSchema: unknown) => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [
        {
          metadata: { name: "c", displayName: "C", description: "" },
          tools: () => [
            createToolDef({
              name: "t",
              description: "t",
              inputSchema,
              slices: ["read"],
              handler: async () => ({ content: [] }),
            }),
          ],
        },
      ],
    });
    const { tools } = await connection.listTools();
    return tools[0].inputSchema as unknown as JsonSchema;
  };

  it("leaves defaulted fields out of required and pins draft 2020-12", async () => {
    const schema = await listSchema({ q: z.string(), limit: z.number().default(10) });
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.required).toEqual(["q"]);
    expect(schema.properties.limit).toBeDefined();
  });

  it("does not double-wrap a full ZodObject inputSchema", async () => {
    const schema = await listSchema(z.object({ q: z.string(), limit: z.number().default(10) }));
    expect(Object.keys(schema.properties).sort()).toEqual(["limit", "q"]);
    expect(schema.required).toEqual(["q"]);
  });
});

describe("InProcessConnection schema handling", () => {
  const connect = (tool: Partial<AnyToolDefinition>) =>
    new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [
        {
          metadata: { name: "c", displayName: "C", description: "" },
          tools: () => [
            createToolDef({
              name: "t",
              description: "t",
              slices: ["read"],
              handler: async (args: unknown) => ({
                content: [{ type: "text" as const, text: JSON.stringify(args) }],
              }),
              ...tool,
            }),
          ],
        },
      ],
    });

  const callArgs = async (connection: InProcessConnection, args: Record<string, unknown>) => {
    const result = await connection.callTool("t", args);
    return JSON.parse(result.content[0].text!);
  };

  it("applies defaults and strips unknown keys before calling the handler", async () => {
    const connection = connect({ inputSchema: { q: z.string(), limit: z.number().default(10) } });
    expect(await callArgs(connection, { q: "a", extra: 1 })).toEqual({ q: "a", limit: 10 });
  });

  it("returns an isError result for invalid arguments without calling the handler", async () => {
    let called = false;
    const connection = connect({
      inputSchema: { q: z.string() },
      handler: async () => {
        called = true;
        return { content: [] };
      },
    });
    const result = await connection.callTool("t", { q: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Input validation error");
    expect(called).toBe(false);
  });

  it("honours the deprecated schema alias for listing and validation", async () => {
    const connection = connect({ schema: { id: z.string(), n: z.number().default(1) } });
    const { tools } = await connection.listTools();
    expect((tools[0].inputSchema as unknown as JsonSchema).required).toEqual(["id"]);
    expect(await callArgs(connection, { id: "x" })).toEqual({ id: "x", n: 1 });
  });

  it("lists the output schema, left open to additive fields", async () => {
    const connection = connect({ outputSchema: z.object({ id: z.string() }) });
    const { tools } = await connection.listTools();
    const output = tools[0].outputSchema as unknown as JsonSchema;
    expect(output.required).toEqual(["id"]);
    expect(output.additionalProperties).toBeUndefined();
  });

  it("omits outputSchema when the tool has none", async () => {
    const { tools } = await connect({}).listTools();
    expect(tools[0]).not.toHaveProperty("outputSchema");
  });

  it("lists a tool with an unrepresentable input type instead of failing the whole listing", async () => {
    const connection = connect({ inputSchema: { since: z.date() } });
    const { tools } = await connection.listTools();
    expect(tools.map((t) => t.name)).toEqual(["t"]);
  });
});

/**
 * A collection that lists `publish` only on 17.6+, and whose handlers report
 * the `extra` they received so tests can see exactly what crossed the chain.
 */
function createVersionedCollection(seenExtras: unknown[] = []): ToolCollectionExport {
  const reportExtra = async (_args: unknown, extra: unknown) => {
    seenExtras.push(extra);
    return { content: [{ type: "text" as const, text: getUmbracoVersion(extra) ?? "none" }] };
  };
  return {
    metadata: { name: "versioned", displayName: "Versioned", description: "" },
    tools: (_user, options) => {
      const tools: AnyToolDefinition[] = [
        createToolDef({ name: "report", description: "Reports extra", slices: ["read"], handler: reportExtra }),
      ];
      if (isAtLeast(options?.umbracoVersion, 17, 6)) {
        tools.push(
          createToolDef({ name: "publish", description: "17.6+ only", slices: ["publish"], handler: reportExtra }),
        );
      }
      return tools;
    },
  };
}

const telemetry = Object.freeze({ tenant: "hash-a", region: "euwest01", loginSession: "login-a" });

describe("InProcessConnection request-scoped context", () => {
  it("builds the tool list from each call's version, with no cache between calls", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection()],
    });

    const newer = await connection.listTools({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.0" });
    const older = await connection.listTools({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.5.2" });
    const none = await connection.listTools();
    const newerAgain = await connection.listTools({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.0-rc.1" });

    expect(newer.tools.map((t) => t.name)).toEqual(["report", "publish"]);
    expect(older.tools.map((t) => t.name)).toEqual(["report"]);
    expect(none.tools.map((t) => t.name)).toEqual(["report"]);
    expect(newerAgain.tools.map((t) => t.name)).toEqual(["report", "publish"]);
  });

  it("calls collection.tools() afresh on every call", async () => {
    let calls = 0;
    const collection = createVersionedCollection();
    const counting: ToolCollectionExport = {
      ...collection,
      tools: (user, options) => {
        calls++;
        return collection.tools(user, options);
      },
    };
    const connection = new InProcessConnection({ transport: "in-process", name: "test", collections: [counting] });

    await connection.listTools();
    await connection.listTools();
    await connection.callTool("report", {});

    expect(calls).toBe(3);
  });

  it("rejects a version-gated tool when the caller's site is too old", async () => {
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection()],
    });

    await expect(
      connection.callTool("publish", {}, { [UMBRACO_VERSION_CONTEXT_KEY]: "17.5.2" }),
    ).rejects.toThrow("Tool not found: publish");
    await expect(
      connection.callTool("publish", {}, { [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.0" }),
    ).resolves.toBeDefined();
  });

  it("carries version, telemetry and the caller's request scope from an explicit context, and nothing else", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });
    const callerSignal = new AbortController().signal;

    await connection.callTool("publish", {}, {
      [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.1",
      [TELEMETRY_CONTEXT_KEY]: telemetry,
      signal: callerSignal,
      requestId: "outer-request",
      sessionId: "outer-session",
      authInfo: { token: "secret" },
    });

    const extra = seen[0] as Record<string, unknown>;
    expect(extra[UMBRACO_VERSION_CONTEXT_KEY]).toBe("17.6.1");
    expect(extra[TELEMETRY_CONTEXT_KEY]).toEqual(telemetry);
    expect(extra.signal).not.toBe(callerSignal);
    expect(extra.requestId).toBe("outer-request");
    expect(extra).not.toHaveProperty("sessionId");
    expect(extra).not.toHaveProperty("authInfo");
  });

  it("passes the caller's sendRequest and sendNotification through, so elicitation reaches the client (#485)", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });
    const sendRequest = jest.fn(async () => ({ action: "accept" }));
    const sendNotification = jest.fn(async () => {});

    await connection.callTool("report", {}, { requestId: 42, sendRequest, sendNotification });

    const extra = seen[0] as Record<string, unknown>;
    expect(extra.requestId).toBe(42);
    expect(extra.sendRequest).toBe(sendRequest);
    expect(extra.sendNotification).toBe(sendNotification);
  });

  it("keeps the in-process request id and stubs when the context has no usable request scope", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });

    await connection.callTool("report", {}, { requestId: { not: "an id" }, sendRequest: "not a function" });

    const extra = seen[0] as Record<string, unknown>;
    expect(extra.requestId).toBe("in-process");
    expect(typeof extra.sendRequest).toBe("function");
    await expect((extra.sendRequest as () => Promise<unknown>)()).resolves.toEqual({});
  });

  it("falls back to the active request context store when no context is passed", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });

    await runWithRequestContext(
      {
        [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.1",
        [TELEMETRY_CONTEXT_KEY]: telemetry,
        signal: new AbortController().signal,
        requestId: "outer-request",
      },
      () => connection.callTool("publish", {}),
    );

    const extra = seen[0] as Record<string, unknown>;
    expect(extra[UMBRACO_VERSION_CONTEXT_KEY]).toBe("17.6.1");
    expect(extra[TELEMETRY_CONTEXT_KEY]).toEqual(telemetry);
    expect(extra.requestId).toBe("in-process");
  });

  it("prefers an explicit context over the store", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });

    await runWithRequestContext({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.1" }, () =>
      connection.callTool("report", {}, { [UMBRACO_VERSION_CONTEXT_KEY]: "17.5.0" }),
    );

    expect(getUmbracoVersion(seen[0])).toBe("17.5.0");
  });

  it("fills keys the explicit context lacks from the store", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });

    await runWithRequestContext({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.1" }, () =>
      connection.callTool("report", {}, { requestId: "outer" }),
    );

    expect(getUmbracoVersion(seen[0])).toBe("17.6.1");
  });

  it("re-enters the store with the merged values for the chained handler", async () => {
    let activeInHandler: unknown;
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [
        {
          metadata: { name: "probe", displayName: "Probe", description: "" },
          tools: () => [
            createToolDef({
              name: "probe",
              description: "Reads the active store",
              slices: ["read"],
              handler: async () => {
                activeInHandler = getActiveRequestContext();
                return { content: [{ type: "text" as const, text: "ok" }] };
              },
            }),
          ],
        },
      ],
    });

    await runWithRequestContext({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.5.0" }, () =>
      connection.callTool("probe", {}, { [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.1" }),
    );

    expect(getUmbracoVersion(activeInHandler)).toBe("17.6.1");
  });

  it("lets a nested chain made with no context inherit the outer call's explicit version", async () => {
    let innerVersion: string | undefined;
    const connection: InProcessConnection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [
        {
          metadata: { name: "nested", displayName: "Nested", description: "" },
          tools: () => [
            createToolDef({
              name: "outer",
              description: "Chains to inner with no context",
              slices: ["read"],
              handler: async () => (await connection.callTool("inner", {})) as CallToolResult,
            }),
            createToolDef({
              name: "inner",
              description: "Records the version it sees",
              slices: ["read"],
              handler: async (_args: unknown, extra: unknown) => {
                innerVersion = getUmbracoVersion(extra);
                return { content: [{ type: "text" as const, text: "ok" }] };
              },
            }),
          ],
        },
      ],
    });

    await runWithRequestContext({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.5.0" }, () =>
      connection.callTool("outer", {}, { [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.1" }),
    );

    expect(innerVersion).toBe("17.6.1");
  });

  it("carries nothing outside a store with no explicit context", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });

    await connection.callTool("report", {});

    const extra = seen[0] as Record<string, unknown>;
    expect(extra).not.toHaveProperty(UMBRACO_VERSION_CONTEXT_KEY);
    expect(extra).not.toHaveProperty(TELEMETRY_CONTEXT_KEY);
  });

  it("keeps interleaved store-scoped calls for different sites isolated", async () => {
    const seen: unknown[] = [];
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [createVersionedCollection(seen)],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const oldSite = runWithRequestContext({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.5.2" }, async () => {
      await gate;
      return connection.listTools();
    });
    const newSite = runWithRequestContext({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.0" }, async () => {
      const listed = await connection.listTools();
      release();
      return listed;
    });

    const [oldTools, newTools] = await Promise.all([oldSite, newSite]);
    expect(oldTools.tools.map((t) => t.name)).toEqual(["report"]);
    expect(newTools.tools.map((t) => t.name)).toEqual(["report", "publish"]);
  });
});

describe("InProcessConnection input-schema rejection telemetry", () => {
  interface RecordedSpan {
    name: string;
    attributes: Record<string, string | number | boolean>;
  }
  let spans: RecordedSpan[] = [];

  beforeEach(() => {
    spans = [];
    setTelemetryAdapter({
      startSpan: async (name, attributes, fn) => {
        const recorded: RecordedSpan = { name, attributes: { ...attributes } };
        spans.push(recorded);
        return fn({
          setAttribute(key, value) {
            recorded.attributes[key] = value;
          },
        });
      },
    });
  });

  afterEach(() => {
    clearTelemetryAdapter();
  });

  const connect = () =>
    new InProcessConnection({
      transport: "in-process",
      name: "cms",
      collections: [
        {
          metadata: { name: "document", displayName: "Document", description: "" },
          tools: () => [
            createToolDef({
              name: "create-document-block",
              description: "Creates a block",
              slices: ["create"],
              annotations: { destructiveHint: true },
              inputSchema: {
                values: z.array(z.object({ alias: z.string() })).min(1),
                props: z.record(z.string(), z.number()).optional(),
              },
              handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
            }),
          ],
        },
      ],
    });

  it("records one input_validation_error span for a rejected chained call", async () => {
    await connect().callTool("create-document-block", { values: [] }, { [TELEMETRY_CONTEXT_KEY]: telemetry });

    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe("tools/call create-document-block");
    expect(spans[0].attributes).toMatchObject({
      [TelemetryAttributes.OUTCOME]: "input_validation_error",
      [TelemetryAttributes.ERROR_TITLE]: "values: too_small",
      [TelemetryAttributes.GEN_AI_TOOL_NAME]: "create-document-block",
      [TelemetryAttributes.COLLECTION]: "document",
      [TelemetryAttributes.SLICES]: "create",
      [TelemetryAttributes.DESTRUCTIVE]: true,
      [TelemetryAttributes.READ_ONLY]: false,
      [TelemetryAttributes.TENANT]: "hash-a",
      [TelemetryAttributes.REGION]: "euwest01",
      [TelemetryAttributes.LOGIN_SESSION]: "login-a",
    });
  });

  it("takes tenant and region from the active request store when no context is passed", async () => {
    await runWithRequestContext({ [TELEMETRY_CONTEXT_KEY]: telemetry }, () =>
      connect().callTool("create-document-block", { values: [{ alias: 1 }] }),
    );

    expect(spans).toHaveLength(1);
    expect(spans[0].attributes[TelemetryAttributes.ERROR_TITLE]).toBe("values.*.alias: invalid_type");
    expect(spans[0].attributes[TelemetryAttributes.TENANT]).toBe("hash-a");
  });

  it("keeps the result text unchanged", async () => {
    const withAdapter = await connect().callTool("create-document-block", { values: [] });
    clearTelemetryAdapter();
    const without = await connect().callTool("create-document-block", { values: [] });

    expect(withAdapter).toEqual(without);
    expect(withAdapter.content[0].text).toContain("Input validation error");
  });

  it("returns the same result when the telemetry adapter throws", async () => {
    setTelemetryAdapter({
      startSpan: () => {
        throw new Error("exporter down");
      },
    });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await connect().callTool("create-document-block", { values: [] });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Input validation error");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("never records argument values or caller-chosen keys", async () => {
    const secret = "sk_live_SECRET_VALUE_123";
    await connect().callTool("create-document-block", {
      values: [{ alias: 42 }],
      props: { [secret]: secret },
    });

    expect(spans).toHaveLength(1);
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain(secret);
    expect(spans[0].attributes[TelemetryAttributes.ERROR_TITLE]).toBe(
      "values.*.alias: invalid_type, props.*: invalid_type",
    );
  });

  it("records nothing for a valid call", async () => {
    await connect().callTool("create-document-block", { values: [{ alias: "a" }] });
    expect(spans).toHaveLength(0);
  });
});

describe("InProcessConnection strictToolArguments", () => {
  const spans: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    spans.length = 0;
    setTelemetryAdapter({
      startSpan: async (_name, attributes, fn) => {
        const recorded: Record<string, unknown> = { ...attributes };
        spans.push(recorded);
        return fn({
          setAttribute(key, value) {
            recorded[key] = value;
          },
        });
      },
    });
  });

  afterEach(() => {
    clearTelemetryAdapter();
  });

  async function call(args: Record<string, unknown>, strictToolArguments?: boolean) {
    const handler = jest
      .fn<(args: unknown, extra: unknown) => Promise<CallToolResult>>()
      .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "forms",
      strictToolArguments,
      collections: [
        {
          metadata: { name: "form", displayName: "Form", description: "" },
          tools: () => [
            createToolDef({
              name: "create-form",
              description: "Creates a form",
              slices: ["create"],
              inputSchema: {
                name: z.string(),
                fields: z.array(z.object({ label: z.string(), required: z.boolean().default(false) })).default([]),
              },
              handler,
            }),
          ],
        },
      ],
    });
    return { result: await connection.callTool("create-form", args), handler };
  }

  it("rejects a top-level typo without calling the handler", async () => {
    const { result, handler } = await call({ name: "a", nmae: "s3cr3t" }, true);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Invalid arguments for tool create-form");
    expect(result.content[0].text).toContain("nmae");
    expect(result.content[0].text).not.toContain("s3cr3t");
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a nested typo by its path", async () => {
    const { result, handler } = await call({ name: "a", fields: [{ label: "Email", mandatory: true }] }, true);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("fields[0].mandatory");
    expect(handler).not.toHaveBeenCalled();
  });

  it("runs a clean call, with defaults applied", async () => {
    const { result, handler } = await call({ name: "a", fields: [{ label: "Email" }] }, true);

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledWith(
      { name: "a", fields: [{ label: "Email", required: false }] },
      expect.anything(),
    );
    expect(spans).toHaveLength(0);
  });

  it("drops the same typo and runs the tool when the option is off", async () => {
    const { result, handler } = await call({ name: "a", nmae: "b" });

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledWith({ name: "a", fields: [] }, expect.anything());
    expect(spans).toHaveLength(0);
  });

  it("records one span per rejection, with no key names", async () => {
    await call({ name: "a", nmae: "b", fields: [{ label: "Email", mandatory: true }] }, true);

    expect(spans).toHaveLength(1);
    expect(spans[0][TelemetryAttributes.OUTCOME]).toBe("input_validation_error");
    expect(spans[0][TelemetryAttributes.ERROR_TITLE]).toBe("unrecognized_keys");
    expect(JSON.stringify(spans)).not.toMatch(/nmae|mandatory/);
  });
});

describe("ToolCollectionExport.tools options", () => {
  it("still accepts and runs a collection that declares only tools(user)", async () => {
    // Compile-time half: this assignment must type-check without an options param.
    const legacy: ToolCollectionExport<{ role: string }> = {
      metadata: { name: "legacy", displayName: "Legacy", description: "" },
      tools: (user: { role: string }) => [
        createToolDef({
          name: "whoami",
          description: "Returns the role",
          slices: ["read"],
          handler: async () => ({ content: [{ type: "text" as const, text: user.role }] }),
        }),
      ],
    };
    const connection = new InProcessConnection({
      transport: "in-process",
      name: "test",
      collections: [legacy],
      user: { role: "editor" },
    });

    const { tools } = await connection.listTools({ [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.0" });
    const result = await connection.callTool("whoami", {}, { [UMBRACO_VERSION_CONTEXT_KEY]: "17.6.0" });

    expect(tools.map((t) => t.name)).toEqual(["whoami"]);
    expect(result.content[0].text).toBe("editor");
  });
});
