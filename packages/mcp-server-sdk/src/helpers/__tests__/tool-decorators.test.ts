/**
 * Decorator-stack tests for `withStandardDecorators`.
 *
 * Regression guard for umbraco/Umbraco-MCP-Base#127 + #133:
 * - `_meta` (e.g. `openai/fileParams`) must survive every wrapper.
 * - Nested-object input fields (host-injected payloads) must reach the handler
 *   structurally intact when the tool is wrapped via the standard stack.
 */

import { describe, it, expect, jest } from "@jest/globals";
import { z } from "zod";
import { withStandardDecorators, withPreExecutionCheck, withErrorHandling } from "../tool-decorators.js";
import type { ToolCallbackFn } from "../tool-call-params.js";
import { callTool, callToolWithoutInput, firstText, handlerArgs, testTool } from "./tool-harness.js";

describe("withPreExecutionCheck", () => {
  it("forwards a schema-less tool's single-argument call as a single argument", async () => {
    // The MCP SDK calls a tool with no inputSchema as `callback(extra)` — one
    // argument. Hard-destructuring `(args, context)` used to forward that as
    // `originalHandler(extra, undefined)`, dropping the real `context`.
    const handler = jest.fn().mockReturnValue({ content: [] });
    const tool = testTool({ handler });

    const wrapped = withPreExecutionCheck(tool);
    const extra = { sessionId: "sess-1" };
    await callToolWithoutInput(wrapped, extra);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]).toEqual([extra]);
  });
});

describe("withStandardDecorators", () => {
  it("preserves `_meta` declared on the tool definition", () => {
    const tool = testTool({
      inputSchema: { name: z.string() },
      handler: jest.fn().mockReturnValue({ content: [] }),
      _meta: { "openai/fileParams": ["file"] },
    });

    const decorated = withStandardDecorators(tool);
    expect(decorated._meta).toEqual({ "openai/fileParams": ["file"] });
  });

  it("delivers a host-injected nested-object field to the handler verbatim", async () => {
    const handler = jest.fn().mockReturnValue({ content: [] });
    const fileObjectSchema = z.object({
      download_url: z.string(),
      file_id: z.string(),
      mime_type: z.string().optional(),
      file_name: z.string().optional(),
    });
    const tool = testTool({
      name: "create-media-from-file",
      inputSchema: {
        file: fileObjectSchema,
        name: z.string(),
        mediaTypeName: z.string(),
        parentId: z.string().uuid().optional(),
      },
      handler,
      slices: ["create"],
      _meta: { "openai/fileParams": ["file"] },
    });

    const decorated = withStandardDecorators(tool);

    const fileObject = {
      download_url: "https://files.example.com/abc",
      file_id: "file-123",
      mime_type: "image/png",
      file_name: "photo.png",
    };
    await callTool(decorated, {
      file: fileObject,
      name: "photo",
      mediaTypeName: "Image",
    });

    expect(handler).toHaveBeenCalledTimes(1);
    const received = handlerArgs<{ file: typeof fileObject }>(handler);
    expect(received.file).toBe(fileObject);
    expect(received.file).toEqual(fileObject);
  });

  it("carries sessionId and the request-scoped telemetry carrier through the full chain for a tool with no inputSchema", async () => {
    // Regression guard: `withErrorHandling` is the outermost decorator, so
    // it's the one the MCP SDK calls directly. It used to hard-forward two
    // named params (`args, context`), which turned the SDK's one-argument
    // `(extra)` call — how it invokes any tool that declares no inputSchema,
    // e.g. `get-server-info` — into a two-argument `(extra, undefined)` call
    // for every decorator inside, silently dropping `context` and with it
    // `mcp.session.id` plus the tenant/region/login-session telemetry carrier.
    jest.resetModules();
    const telemetry = await import("../../telemetry/index.js");
    const { withStandardDecorators } = await import("../tool-decorators.js");

    const spans: Array<{ attributes: Record<string, unknown> }> = [];
    telemetry.setTelemetryAdapter({
      startSpan: async (_name, attributes, fn) => {
        const recorded = { attributes: { ...attributes } };
        spans.push(recorded);
        return fn({
          setAttribute(key, value) {
            recorded.attributes[key] = value;
          },
        });
      },
    });

    const tool = testTool({
      name: "get-server-info",
      handler: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });

    const decorated = withStandardDecorators(tool);
    // Applied the same way a host applies it at registration time.
    const registered = telemetry.withRequestTelemetryContext(decorated.handler as ToolCallbackFn, {
      tenant: "hash-a",
      region: "euwest01",
      loginSession: "login-a",
    });

    // Exactly how the MCP SDK calls a tool that declares no inputSchema:
    // one argument, the request-handler `extra`.
    await registered({ sessionId: "sess-1" });

    expect(spans).toHaveLength(1);
    expect(spans[0].attributes["mcp.session.id"]).toBe("sess-1");
    expect(spans[0].attributes["umbraco.mcp.tenant"]).toBe("hash-a");
    expect(spans[0].attributes["umbraco.mcp.region"]).toBe("euwest01");
    expect(spans[0].attributes["umbraco.mcp.login_session"]).toBe("login-a");
  });
});

describe("withErrorHandling with a status-less error body", () => {
  it.each(["", "Not Found"])("surfaces the HTTP status in the tool-result text (statusText %j)", async (statusText) => {
    const { withErrorHandling } = await import("../tool-decorators.js");
    const { UmbracoApiError, toProblemDetails } = await import("../api-call-helpers.js");

    const tool = testTool({
      handler: async () => {
        throw new UmbracoApiError(toProblemDetails({ status: 404, statusText, data: {} }));
      },
    });

    const result = await callTool(withErrorHandling(tool));

    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("404");
    expect(text).not.toContain("undefined");
  });
});

describe("withErrorHandling stderr logging", () => {
  const secret = "jane.doe@example.com is already in use";

  async function run(optIn: boolean) {
    const { withErrorHandling } = await import("../tool-decorators.js");
    const { UmbracoApiError } = await import("../api-call-helpers.js");
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    if (optIn) process.env.UMBRACO_MCP_LOG_ERROR_BODIES = "true";
    try {
      const tool = testTool({
        name: "create-member",
        handler: async () => {
          throw new UmbracoApiError({ status: 400, title: "Invalid", detail: secret });
        },
      });
      const result = await callTool(withErrorHandling(tool));
      return { logged: JSON.stringify(spy.mock.calls), result };
    } finally {
      delete process.env.UMBRACO_MCP_LOG_ERROR_BODIES;
      spy.mockRestore();
    }
  }

  it("logs the tool name and status but not the error body by default, and still returns it to the caller", async () => {
    const { logged, result } = await run(false);
    expect(logged).toContain("create-member");
    expect(logged).toContain("400");
    expect(logged).not.toContain("jane.doe@example.com");
    expect(JSON.stringify(result.content)).toContain("jane.doe@example.com");
  });

  it("logs the full error when UMBRACO_MCP_LOG_ERROR_BODIES=true", async () => {
    const { logged } = await run(true);
    expect(logged).toContain("jane.doe@example.com");
  });
});

describe("withErrorHandling with an unanswered confirmation", () => {
  it("returns a 408 error result saying nothing was changed", async () => {
    const { withErrorHandling } = await import("../tool-decorators.js");
    const { ConfirmationTimeoutError } = await import("../elicitation.js");

    const tool = testTool({
      handler: async () => {
        throw new ConfirmationTimeoutError();
      },
    });

    const result = await callTool(withErrorHandling(tool));

    expect(result.isError).toBe(true);
    const problem = JSON.parse(firstText(result));
    expect(problem.status).toBe(408);
    expect(problem.detail).toBe(
      "No response to the confirmation prompt, so nothing was changed. Ask the user and call the tool again to retry.",
    );
  });
});

describe("withErrorHandling schema conversion check (#417)", () => {
  const make = (extra: Record<string, unknown>) =>
    testTool({ name: "bad-tool", handler: jest.fn(), ...extra });

  it("throws naming the tool and field when an input field is z.date()", () => {
    const tool = make({ inputSchema: { name: z.string(), when: z.date() } });
    expect(() => withErrorHandling(tool)).toThrow(/Tool "bad-tool": inputSchema \(field "when"\) cannot be converted/);
    expect(() => withStandardDecorators(tool)).toThrow(/bad-tool/);
  });

  it("throws naming the tool when the output schema contains z.date()", () => {
    const tool = make({ outputSchema: { at: z.date() } });
    expect(() => withErrorHandling(tool)).toThrow(/Tool "bad-tool": outputSchema \(field "at"\) cannot be converted/);
    const full = make({ outputSchema: z.object({ at: z.date() }) });
    expect(() => withErrorHandling(full)).toThrow(/Tool "bad-tool": outputSchema \(field "at"\) cannot be converted/);
  });

  it("still wraps a normal tool", () => {
    const tool = make({ inputSchema: { name: z.string() }, outputSchema: { ok: z.boolean() } });
    expect(() => withStandardDecorators(tool)).not.toThrow();
  });
});
