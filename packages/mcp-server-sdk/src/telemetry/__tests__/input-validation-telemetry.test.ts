/**
 * Input-Schema Rejection Telemetry Tests
 *
 * Every test drives a real `McpServer` <-> `Client` pair over an in-memory
 * transport, because the thing being instrumented is the MCP SDK's own
 * `tools/call` handler. What's protected:
 * 1. A schema rejection produces exactly one span, classified as
 *    `input_validation_error`, with a `path: code` title.
 * 2. Nothing the caller sees changes — result text and `tools/list`.
 * 3. No argument value, and no caller-chosen key, ever reaches the span.
 * 4. The SDK still has the private method this relies on (guard test).
 */

import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { useInputValidationTelemetry, summarizeInputIssues } from "../input-validation-telemetry.js";
import { useDraft202012ToolSchemas } from "../../helpers/strict-json-schema-tools.js";
import { withTelemetry } from "../with-telemetry.js";
import { setTelemetryAdapter, clearTelemetryAdapter } from "../adapter.js";
import { registerToolCollection, clearToolCollections } from "../tool-collection-registry.js";
import { TelemetryAttributes } from "../attributes.js";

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
  clearToolCollections();
});

const TOOL_NAME = "add-block";

const inputSchema = {
  values: z.array(z.object({ alias: z.string() })).min(1),
  props: z.record(z.string(), z.number()).optional(),
  name: z.string().max(3).optional(),
};

/**
 * Registers one tool the way hosts do (handler run through `withTelemetry`,
 * so its slices are recorded), optionally installs the helper, and returns a
 * connected client.
 */
async function connect(options: {
  instrument?: number;
  requestTelemetry?: Parameters<typeof useInputValidationTelemetry>[1];
} = {}) {
  const server = new McpServer({ name: "test-server", version: "1.0.0" });
  const tool = withTelemetry({
    name: TOOL_NAME,
    description: "Adds a block",
    inputSchema,
    slices: ["create"],
    annotations: { destructiveHint: true },
    handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any);
  registerToolCollection(TOOL_NAME, "blocks");
  server.registerTool(
    TOOL_NAME,
    { description: tool.description, inputSchema, annotations: tool.annotations },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tool.handler as any,
  );
  useDraft202012ToolSchemas(server);
  for (let i = 0; i < (options.instrument ?? 1); i++) {
    useInputValidationTelemetry(server, options.requestTelemetry);
  }

  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callOnce(args: Record<string, unknown>, options: Parameters<typeof connect>[0] = {}) {
  const { client, close } = await connect(options);
  try {
    return await client.callTool({ name: TOOL_NAME, arguments: args });
  } finally {
    await close();
  }
}

function rejectionSpans(): RecordedSpan[] {
  return spans.filter((s) => s.attributes[TelemetryAttributes.OUTCOME] === "input_validation_error");
}

describe("useInputValidationTelemetry", () => {
  it("emits one input_validation_error span with a path: code title for a schema-invalid call", async () => {
    const result = await callOnce({ values: [] });

    expect(result.isError).toBe(true);
    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span.name).toBe(`tools/call ${TOOL_NAME}`);
    expect(span.attributes).toEqual({
      [TelemetryAttributes.MCP_METHOD_NAME]: "tools/call",
      [TelemetryAttributes.GEN_AI_TOOL_NAME]: TOOL_NAME,
      [TelemetryAttributes.READ_ONLY]: false,
      [TelemetryAttributes.DESTRUCTIVE]: true,
      [TelemetryAttributes.DRY_RUN]: false,
      [TelemetryAttributes.SLICES]: "create",
      [TelemetryAttributes.COLLECTION]: "blocks",
      [TelemetryAttributes.OUTCOME]: "input_validation_error",
      [TelemetryAttributes.ERROR_TITLE]: "values: too_small",
    });
  });

  it("writes array indexes as * in the title", async () => {
    await callOnce({ values: [{ alias: 1 }, { alias: 2 }] });

    expect(rejectionSpans()).toHaveLength(1);
    // Two identical issues collapse to one entry.
    expect(rejectionSpans()[0].attributes[TelemetryAttributes.ERROR_TITLE]).toBe("values.*.alias: invalid_type");
  });

  it("does not run the handler, and emits no handler span, on a rejection", async () => {
    await callOnce({});

    expect(spans).toHaveLength(1);
    expect(spans[0].attributes[TelemetryAttributes.ERROR_TITLE]).toBe("values: invalid_type");
  });

  it("emits nothing extra for a valid call", async () => {
    const result = await callOnce({ values: [{ alias: "a" }] });

    expect(result.isError).toBeFalsy();
    expect(rejectionSpans()).toHaveLength(0);
    expect(spans).toHaveLength(1);
    expect(spans[0].attributes[TelemetryAttributes.OUTCOME]).toBe("success");
  });

  it("returns byte-identical result text to an uninstrumented server", async () => {
    const args = { values: [{ alias: 1 }], props: { k: "x" }, name: "toolong" };

    const without = await callOnce(args, { instrument: 0 });
    const withHelper = await callOnce(args);

    expect(JSON.stringify(withHelper)).toBe(JSON.stringify(without));
    expect((withHelper.content as Array<{ text: string }>)[0].text).toContain("Input validation error");
  });

  it("advertises identical tools/list output with and without the helper", async () => {
    const list = async (instrument: number) => {
      const { client, close } = await connect({ instrument });
      try {
        return await client.listTools();
      } finally {
        await close();
      }
    };

    expect(JSON.stringify(await list(1))).toBe(JSON.stringify(await list(0)));
  });

  it("never records an argument value or a caller-chosen record key", async () => {
    const SECRET_VALUE = "s3cr3t-VALUE-4f9a";
    const SECRET_KEY = "s3cr3t-KEY-b7e2";

    await callOnce({
      values: [{ alias: 42, extra: SECRET_VALUE }],
      props: { [SECRET_KEY]: SECRET_VALUE },
      name: SECRET_VALUE,
    });

    expect(rejectionSpans()).toHaveLength(1);
    const span = rejectionSpans()[0];
    const serialized = JSON.stringify(span);
    expect(serialized).not.toContain(SECRET_VALUE);
    expect(serialized).not.toContain(SECRET_KEY);
    expect(serialized).not.toContain("s3cr3t");
    expect(span.attributes[TelemetryAttributes.ERROR_TITLE]).toBe(
      "values.*.alias: invalid_type, props.*: invalid_type, name: too_big",
    );
  });

  it("is idempotent: calling it twice still emits exactly one span per rejection", async () => {
    const { client, close } = await connect({ instrument: 2 });
    try {
      await client.callTool({ name: TOOL_NAME, arguments: { values: [] } });
      await client.callTool({ name: TOOL_NAME, arguments: { values: [] } });
    } finally {
      await close();
    }

    expect(rejectionSpans()).toHaveLength(2);
    expect(spans).toHaveLength(2);
  });

  it("adds tenant and region when requestTelemetry is supplied", async () => {
    await callOnce({ values: [] }, { requestTelemetry: { tenant: "hashed-tenant", region: "euwest01" } });

    const span = rejectionSpans()[0];
    expect(span.attributes[TelemetryAttributes.TENANT]).toBe("hashed-tenant");
    expect(span.attributes[TelemetryAttributes.REGION]).toBe("euwest01");
    // No `extra` at this point, so no MCP session id.
    expect(span.attributes).not.toHaveProperty(TelemetryAttributes.MCP_SESSION_ID);
  });

  it("still emits the span, without tenant or region, when requestTelemetry is absent", async () => {
    await callOnce({ values: [] });

    const span = rejectionSpans()[0];
    expect(span).toBeDefined();
    expect(span.attributes).not.toHaveProperty(TelemetryAttributes.TENANT);
    expect(span.attributes).not.toHaveProperty(TelemetryAttributes.REGION);
  });

  it("returns the same error even when the telemetry adapter throws", async () => {
    const args = { values: [] };
    const reference = await callOnce(args, { instrument: 0 });

    setTelemetryAdapter({
      startSpan: () => {
        throw new Error("exporter down");
      },
    });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = await callOnce(args);
      expect(JSON.stringify(result)).toBe(JSON.stringify(reference));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not classify a throwing schema (server bug) as input_validation_error", async () => {
    const server = new McpServer({ name: "test-server", version: "1.0.0" });
    server.registerTool(
      "buggy",
      {
        description: "Schema whose refine throws",
        inputSchema: {
          x: z.string().refine(() => {
            throw new TypeError("bug in refine");
          }),
        },
      },
      async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    );
    useInputValidationTelemetry(server);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: "buggy", arguments: { x: "a" } });
      expect(result.isError).toBe(true);
      expect(rejectionSpans()).toHaveLength(0);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("guard: the MCP SDK still validates tool input through McpServer.validateToolInput", async () => {
    // If this fails, the SDK renamed or removed the private method this
    // helper overrides; see the v2 note in input-validation-telemetry.ts.
    expect(typeof (McpServer.prototype as unknown as Record<string, unknown>).validateToolInput).toBe("function");

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await callOnce({ values: [] });
      // Installed (no "not found" warning) and actually on the call path.
      expect(errorSpy).not.toHaveBeenCalled();
      expect(rejectionSpans()).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("summarizeInputIssues", () => {
  const issue = (path: PropertyKey[], code: string) => ({ path, code, message: "ignored", input: "ignored" });

  it("keeps keys a union branch defines and wildcards the rest", () => {
    const schema = z.object({
      block: z.union([z.object({ alias: z.string() }), z.object({ key: z.string() })]),
    });

    expect(summarizeInputIssues(schema, [issue(["block", "alias"], "invalid_type")])).toBe("block.alias: invalid_type");
    expect(summarizeInputIssues(schema, [issue(["block", "chosen"], "unrecognized_keys")])).toBe("block.*: unrecognized_keys");
  });

  it("follows optional, default, lazy and nested record wrappers", () => {
    const schema = z.object({
      meta: z.lazy(() => z.record(z.string(), z.object({ label: z.string() }).optional())).default({}),
    });

    expect(summarizeInputIssues(schema, [issue(["meta", "anyKey", "label"], "invalid_type")])).toBe(
      "meta.*.label: invalid_type",
    );
  });

  it("wildcards everything below an untyped value", () => {
    const schema = z.object({ data: z.any() });

    expect(summarizeInputIssues(schema, [issue(["data", "secret", "deeper"], "custom")])).toBe("data.*.*: custom");
  });

  it("reports a root-level issue as its code alone", () => {
    expect(summarizeInputIssues(z.object({}), [issue([], "invalid_type")])).toBe("invalid_type");
  });

  it("caps the title at 100 characters", () => {
    const shape: Record<string, z.ZodString> = {};
    const issues = [];
    for (let i = 0; i < 20; i++) {
      shape[`field${i}`] = z.string();
      issues.push(issue([`field${i}`], "invalid_type"));
    }

    const title = summarizeInputIssues(z.object(shape), issues)!;
    expect(title.length).toBe(100);
    expect(title.startsWith("field0: invalid_type, field1: invalid_type")).toBe(true);
  });

  it("drops an issue whose code isn't a Zod code", () => {
    expect(summarizeInputIssues(z.object({ a: z.string() }), [issue(["a"], "Leaked Message!")])).toBeUndefined();
  });
});
