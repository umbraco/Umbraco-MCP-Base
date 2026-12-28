/**
 * Strict Tool Arguments Tests
 *
 * Every test drives a real `McpServer` <-> `Client` pair over an in-memory
 * transport, because the arguments are checked inside the MCP SDK's own
 * `tools/call` handler.
 */

import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { useStrictToolArguments } from "../strict-tool-arguments.js";
import { useInputValidationTelemetry } from "../../telemetry/input-validation-telemetry.js";
import { setTelemetryAdapter, clearTelemetryAdapter } from "../../telemetry/adapter.js";
import { TelemetryAttributes } from "../../telemetry/attributes.js";

const TOOL_NAME = "create-form";

const inputSchema = {
  name: z.string(),
  fields: z.array(z.object({ label: z.string(), required: z.boolean().default(false) })).default([]),
  settings: z.record(z.string(), z.string()).optional(),
  extra: z.object({ known: z.string() }).passthrough().optional(),
};

type Install = (server: McpServer) => void;
const strict: Install = (server) => useStrictToolArguments(server);
const telemetry: Install = (server) => useInputValidationTelemetry(server);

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

/** Runs `use` against a client connected to a server with one tool and the given helpers installed, in order. */
async function withClient<T>(
  installs: Install[],
  use: (client: Client, handler: jest.Mock) => Promise<T>,
): Promise<T> {
  const server = new McpServer({ name: "test-server", version: "1.0.0" });
  const handler = jest.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
  server.registerTool(TOOL_NAME, { description: "Creates a form", inputSchema }, handler);
  for (const install of installs) install(server);

  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await use(client, handler as unknown as jest.Mock);
  } finally {
    await client.close();
    await server.close();
  }
}

async function call(args: Record<string, unknown>, installs: Install[] = [strict]) {
  return withClient(installs, async (client, handler) => {
    const result = await client.callTool({ name: TOOL_NAME, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    return { result, text, handler };
  });
}

describe("useStrictToolArguments", () => {
  it("rejects a top-level typo without running the handler", async () => {
    const { result, text, handler } = await call({ name: "a", nmae: "b" });

    expect(result.isError).toBe(true);
    expect(text).toContain(`Input validation error: Invalid arguments for tool ${TOOL_NAME}`);
    expect(text).toContain("not in the input schema: nmae.");
    // The SDK's own InvalidParams error, as for any other rejected arguments
    expect(text).toContain("MCP error -32602:");
    expect(handler).not.toHaveBeenCalled();
  });

  it("rejects a nested typo by its path without running the handler", async () => {
    const { result, text, handler } = await call({
      name: "a",
      fields: [{ label: "Email", mandatory: true }],
    });

    expect(result.isError).toBe(true);
    expect(text).toContain("fields[0].mandatory");
    expect(handler).not.toHaveBeenCalled();
  });

  it("runs a call with only declared keys, with defaults applied", async () => {
    const { result, handler } = await call({ name: "a", fields: [{ label: "Email" }] });

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledWith(
      { name: "a", fields: [{ label: "Email", required: false }] },
      expect.anything(),
    );
  });

  it("accepts keys allowed by z.record or a passthrough object", async () => {
    const args = { name: "a", settings: { anything: "x" }, extra: { known: "k", other: 1 } };
    const { result, handler } = await call(args);

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledWith({ ...args, fields: [] }, expect.anything());
  });

  it("lists exactly 10 unknown keys in full", async () => {
    const unknown = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`bad${i}`, i]));
    const { text } = await call({ name: "a", ...unknown });

    expect(text).toContain("bad9");
    expect(text).not.toContain("more");
  });

  it("caps the list at 10 keys and never includes argument values", async () => {
    const unknown = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`bad${i}`, `s3cr3t-${i}`]));
    const { text } = await call({ name: "s3cr3t-name", ...unknown });

    expect(text).toContain("bad9 and 3 more");
    expect(text).not.toContain("bad10");
    expect(text).not.toContain("s3cr3t");
  });

  it("cuts each listed key path to 100 characters", async () => {
    const longKey = "x".repeat(5_000);
    const { text, handler } = await call({ name: "a", [longKey]: 1 });

    expect(handler).not.toHaveBeenCalled();
    expect(text).toContain(`${"x".repeat(100)}…`);
    expect(text).not.toContain("x".repeat(101));
  });

  it("leaves the SDK's own schema errors unchanged", async () => {
    const args = { name: 1, nmae: "b" };

    expect((await call(args)).result).toEqual((await call(args, [])).result);
  });

  it("changes nothing without the helper: the key is dropped and the call succeeds", async () => {
    const { result, handler } = await call({ name: "a", nmae: "b" }, []);

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledWith({ name: "a", fields: [] }, expect.anything());
  });

  it("does not turn strictness on when only telemetry is installed", async () => {
    const { result, handler } = await call({ name: "a", nmae: "b" }, [telemetry]);

    expect(result.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(spans).toHaveLength(0);
  });

  it("advertises the same tools/list output", async () => {
    const list = (installs: Install[]) => withClient(installs, (client) => client.listTools());

    expect(await list([strict])).toEqual(await list([]));
  });

  it.each([
    ["strict first", [strict, telemetry]],
    ["telemetry first", [telemetry, strict]],
    ["each installed twice", [telemetry, strict, strict, telemetry]],
  ])("records exactly one span per rejection, naming no key: %s", async (_label, installs) => {
    const { result } = await call({ name: "a", nmae: "b", fields: [{ label: "E", mandatory: true }] }, installs);

    expect(result.isError).toBe(true);
    expect(spans).toHaveLength(1);
    expect(spans[0][TelemetryAttributes.OUTCOME]).toBe("input_validation_error");
    expect(spans[0][TelemetryAttributes.ERROR_TITLE]).toBe("unrecognized_keys");
    expect(JSON.stringify(spans)).not.toMatch(/nmae|mandatory/);
  });

  // Each package entry point bundles its own copy of these modules, so the two
  // helpers can come from different copies. Resetting the registry gives a
  // second copy, whose telemetry adapter is never set.
  it.each([
    ["strict first", true],
    ["telemetry first", false],
  ])("records one titled span when the helpers come from different entry points: %s", async (_label, strictFirst) => {
    jest.resetModules();
    const copy = await import("../strict-tool-arguments.js");
    expect(copy.useStrictToolArguments).not.toBe(useStrictToolArguments);
    const otherStrict: Install = (server) => copy.useStrictToolArguments(server);

    const { result } = await call(
      { name: "a", nmae: "b" },
      strictFirst ? [otherStrict, telemetry] : [telemetry, otherStrict],
    );

    expect(result.isError).toBe(true);
    expect(spans).toHaveLength(1);
    expect(spans[0][TelemetryAttributes.ERROR_TITLE]).toBe("unrecognized_keys");
  });

  it("is exported from the main and helpers entry points", async () => {
    expect((await import("../../index.js")).useStrictToolArguments).toBeDefined();
    expect((await import("../index.js")).useStrictToolArguments).toBeDefined();
  });

  it("emits no span without the telemetry helper, for either kind of rejection", async () => {
    expect((await call({ name: "a", nmae: "b" })).result.isError).toBe(true);
    expect((await call({ name: 1 })).result.isError).toBe(true);

    expect(spans).toHaveLength(0);
  });

  it("guard: the MCP SDK still validates tool input through McpServer.validateToolInput", async () => {
    // If this fails, the SDK renamed or removed the private method the shared
    // wrapper overrides; see the v2 note in input-validation-telemetry.ts.
    expect(typeof (McpServer.prototype as unknown as Record<string, unknown>).validateToolInput).toBe("function");

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect((await call({ name: "a", nmae: "b" })).result.isError).toBe(true);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});
