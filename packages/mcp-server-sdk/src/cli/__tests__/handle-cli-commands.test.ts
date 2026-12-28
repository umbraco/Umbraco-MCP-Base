import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { writeFileSync, unlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { ToolCollectionExport } from "../../types/tool-collection.js";
import type { AnyToolDefinition } from "../../types/tool-definition.js";
import type { CollectionConfiguration } from "../../types/collection-configuration.js";
import { DEFAULT_COLLECTION_CONFIG } from "../../types/collection-configuration.js";
import { handleCliCommands } from "../handle-cli-commands.js";
import { isAtLeast } from "../../umbraco-version/request-context.js";
import { testTool, type TestToolFields } from "../../helpers/__tests__/tool-harness.js";

// ============================================================================
// Test fixtures
// ============================================================================

function makeTool(overrides: TestToolFields = {}): AnyToolDefinition {
  return testTool({
    name: "test-tool",
    description: "A test tool",
    slices: ["read"],
    annotations: { readOnlyHint: true },
    inputSchema: {},
    handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    ...overrides,
  });
}

type ServerConfig = NonNullable<Parameters<typeof handleCliCommands>[1]["serverConfig"]>;

function makeCollection(
  name: string,
  tools: AnyToolDefinition[],
): ToolCollectionExport {
  return {
    metadata: { name, displayName: name, description: `${name} collection` },
    tools: () => tools,
  };
}

// ============================================================================
// Helpers for capturing process.exit and console output
// ============================================================================

let exitCode: number | undefined;
let consoleOutput: string;
let consoleErrorOutput: string;
let originalExit: typeof process.exit;
let originalLog: typeof console.log;
let originalError: typeof console.error;

beforeEach(() => {
  exitCode = undefined;
  consoleOutput = "";
  consoleErrorOutput = "";

  originalExit = process.exit;
  originalLog = console.log;
  originalError = console.error;

  // Mock process.exit to throw instead of exiting
  process.exit = ((code?: number) => {
    exitCode = code ?? 0;
    throw new Error(`process.exit(${exitCode})`);
  }) as typeof process.exit;

  console.log = ((...args: unknown[]) => {
    consoleOutput += args.map(String).join(" ") + "\n";
  }) as typeof console.log;

  console.error = ((...args: unknown[]) => {
    consoleErrorOutput += args.map(String).join(" ") + "\n";
  }) as typeof console.error;
});

afterEach(() => {
  process.exit = originalExit;
  console.log = originalLog;
  console.error = originalError;
});

// ============================================================================
// Tests
// ============================================================================

describe("handleCliCommands with a connected site's Umbraco version", () => {
  const gated: ToolCollectionExport = {
    metadata: { name: "docs", displayName: "docs", description: "docs collection" },
    tools: (_user, options) => {
      const tools = [makeTool({ name: "get-doc" })];
      if (isAtLeast(options?.umbracoVersion, 17, 6)) {
        tools.push(makeTool({ name: "publish-doc" }));
      }
      return tools;
    },
  };

  it("--list-tools lists the site's version-gated tools", async () => {
    await expect(
      handleCliCommands([gated], {
        cliFlags: { listTools: true, generateContext: false, debugConfig: false },
        umbracoVersion: "17.6.0",
      }),
    ).rejects.toThrow("process.exit(0)");

    expect(consoleOutput).toContain("publish-doc");
  });

  it("--list-tools lists the oldest variants with no site", async () => {
    await expect(
      handleCliCommands([gated], {
        cliFlags: { listTools: true, generateContext: false, debugConfig: false },
      }),
    ).rejects.toThrow("process.exit(0)");

    expect(consoleOutput).toContain("get-doc");
    expect(consoleOutput).not.toContain("publish-doc");
  });

  it("--describe-tool finds a tool gated on the site's version", async () => {
    await expect(
      handleCliCommands([gated], {
        cliFlags: { listTools: false, describeTool: "publish-doc", generateContext: false, debugConfig: false },
        umbracoVersion: "17.6.0",
      }),
    ).rejects.toThrow("process.exit(0)");

    expect(JSON.parse(consoleOutput).name).toBe("publish-doc");
  });

  it("--describe-tool does not find it on an older site", async () => {
    await expect(
      handleCliCommands([gated], {
        cliFlags: { listTools: false, describeTool: "publish-doc", generateContext: false, debugConfig: false },
        umbracoVersion: "17.5.0",
      }),
    ).rejects.toThrow("process.exit(1)");
  });
});

describe("handleCliCommands", () => {
  const tool1 = makeTool({ name: "get-item", description: "Gets an item", slices: ["read"] });
  const tool2 = makeTool({ name: "delete-item", description: "Deletes an item", slices: ["delete"], annotations: { destructiveHint: true } });
  const collections = [
    makeCollection("items", [tool1, tool2]),
  ];

  it("returns normally when no CLI flags are set", async () => {
    // Should not throw or exit
    handleCliCommands(collections, {
      cliFlags: { listTools: false, generateContext: false, debugConfig: false },
    });
    expect(exitCode).toBeUndefined();
  });

  it("handles --list-tools", async () => {
    await expect(
      handleCliCommands(collections, {
        cliFlags: { listTools: true, generateContext: false, debugConfig: false },
      }),
    ).rejects.toThrow("process.exit(0)");

    expect(exitCode).toBe(0);
    expect(consoleOutput).toContain("get-item");
    expect(consoleOutput).toContain("delete-item");
    expect(consoleOutput).toContain("items");
  });

  it("handles --describe-tool for an existing tool", async () => {
    await expect(
      handleCliCommands(collections, {
        cliFlags: { listTools: false, describeTool: "get-item", generateContext: false, debugConfig: false },
      }),
    ).rejects.toThrow("process.exit(0)");

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(consoleOutput.trim());
    expect(parsed.name).toBe("get-item");
    expect(parsed.collection).toBe("items");
    expect(parsed.slices).toEqual(["read"]);
  });

  it("handles --describe-tool for a missing tool", async () => {
    await expect(
      handleCliCommands(collections, {
        cliFlags: { listTools: false, describeTool: "nonexistent", generateContext: false, debugConfig: false },
      }),
    ).rejects.toThrow("process.exit(1)");

    expect(exitCode).toBe(1);
    expect(consoleErrorOutput).toContain("nonexistent");
    expect(consoleErrorOutput).toContain("--list-tools");
  });

  it("handles --generate-context", async () => {
    await expect(
      handleCliCommands(collections, {
        cliFlags: { listTools: false, generateContext: true, debugConfig: false },
        serverName: "test-server",
        serverVersion: "1.2.3",
      }),
    ).rejects.toThrow("process.exit(0)");

    expect(exitCode).toBe(0);
    expect(consoleOutput).toContain("test-server");
    expect(consoleOutput).toContain("1.2.3");
    expect(consoleOutput).toContain("get-item");
  });

  describe("with filterConfig", () => {
    const readOnlyFilter: CollectionConfiguration = {
      ...DEFAULT_COLLECTION_CONFIG,
      readOnly: true,
    };

    const excludeToolFilter: CollectionConfiguration = {
      ...DEFAULT_COLLECTION_CONFIG,
      disabledTools: ["delete-item"],
    };

    const includeCollectionFilter: CollectionConfiguration = {
      ...DEFAULT_COLLECTION_CONFIG,
      enabledCollections: ["nonexistent"],
    };

    it("--list-tools respects readOnly filter", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: true, generateContext: false, debugConfig: false },
          filterConfig: readOnlyFilter,
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      expect(consoleOutput).toContain("get-item");
      expect(consoleOutput).not.toContain("delete-item");
    });

    it("--list-tools respects disabledTools filter", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: true, generateContext: false, debugConfig: false },
          filterConfig: excludeToolFilter,
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      expect(consoleOutput).toContain("get-item");
      expect(consoleOutput).not.toContain("delete-item");
    });

    it("--describe-tool returns not found for filtered-out tool", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, describeTool: "delete-item", generateContext: false, debugConfig: false },
          filterConfig: readOnlyFilter,
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("delete-item");
    });

    it("--describe-tool still works for included tool", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, describeTool: "get-item", generateContext: false, debugConfig: false },
          filterConfig: readOnlyFilter,
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(consoleOutput.trim());
      expect(parsed.name).toBe("get-item");
    });

    it("--generate-context respects filter", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: true, debugConfig: false },
          serverName: "test-server",
          serverVersion: "1.0.0",
          filterConfig: readOnlyFilter,
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      expect(consoleOutput).toContain("get-item");
      expect(consoleOutput).not.toContain("delete-item");
    });

    it("--generate-context skips empty collections", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: true, debugConfig: false },
          serverName: "test-server",
          serverVersion: "1.0.0",
          filterConfig: includeCollectionFilter,
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      // Collection header should not appear since all tools are filtered out
      expect(consoleOutput).not.toContain("### items");
    });
  });

  describe("--debug-config", () => {
    it("prints resolved config as JSON and exits", async () => {
      const mockConfig = {
        auth: { clientId: "test-id", clientSecret: "test-secret", baseUrl: "http://localhost" },
        readonly: true,
        configSources: {
          clientId: "env" as const,
          clientSecret: "cli" as const,
          baseUrl: "env" as const,
          readonly: "env" as const,
          envFile: "default" as const,
        },
      };

      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: true },
          serverConfig: mockConfig as unknown as ServerConfig,
          filterConfig: { ...DEFAULT_COLLECTION_CONFIG, readOnly: true },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(consoleOutput.trim());
      expect(parsed.auth.clientId.value).toBe("(set)");
      expect(parsed.auth.clientSecret.value).toBe("(set)");
      expect(parsed.auth.baseUrl.value).toBe("http://localhost");
      expect(parsed.filtering.readonly.value).toBe(true);
      expect(parsed.filtering.readonly.source).toBe("env");
      expect(parsed.resolvedFilterConfig.readOnly).toBe(true);
    });

    it("does not leak secrets in output", async () => {
      const mockConfig = {
        auth: { clientId: "my-secret-id", clientSecret: "my-secret-password", baseUrl: "http://localhost" },
        configSources: {
          clientId: "env" as const,
          clientSecret: "env" as const,
          baseUrl: "env" as const,
          envFile: "default" as const,
        },
      };

      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: true },
          serverConfig: mockConfig as unknown as ServerConfig,
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(consoleOutput).not.toContain("my-secret-id");
      expect(consoleOutput).not.toContain("my-secret-password");
    });

    it("prints error when serverConfig not provided", async () => {
      await expect(
      handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: true },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(consoleOutput.trim());
      expect(parsed.error).toContain("serverConfig not passed");
    });
  });

  describe("--call", () => {
    it("calls a tool and prints JSON result", async () => {
      const callableTool = makeTool({
        name: "get-item",
        inputSchema: { id: z.string() },
        handler: async (args: { id: string }) => ({
          content: [{ type: "text" as const, text: JSON.stringify({ id: args.id, name: "Test" }) }],
        }),
      });
      const cols = [makeCollection("items", [callableTool])];

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgs: '{"id":"abc"}' },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(consoleOutput.trim());
      expect(parsed.id).toBe("abc");
      expect(parsed.name).toBe("Test");
    });

    it("prints structuredContent when available", async () => {
      const callableTool = makeTool({
        name: "get-item",
        handler: async () => ({
          content: [],
          structuredContent: { total: 3, items: ["a", "b", "c"] },
        }),
      });
      const cols = [makeCollection("items", [callableTool])];

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item" },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      const parsed = JSON.parse(consoleOutput.trim());
      expect(parsed.total).toBe(3);
      expect(parsed.items).toEqual(["a", "b", "c"]);
    });

    it("exits 1 for nonexistent tool", async () => {
      await expect(
        handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "nonexistent" },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("nonexistent");
      expect(consoleErrorOutput).toContain("--list-tools");
    });

    it("exits 1 for invalid JSON args", async () => {
      await expect(
        handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgs: "not-json" },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("Invalid JSON");
    });

    it("exits 1 when tool handler throws", async () => {
      const failingTool = makeTool({
        name: "fail-tool",
        handler: async () => { throw new Error("API timeout"); },
      });
      const cols = [makeCollection("items", [failingTool])];

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "fail-tool" },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("API timeout");
    });

    describe("input validation", () => {
      const run = (tool: AnyToolDefinition, callToolArgs?: string) =>
        handleCliCommands([makeCollection("items", [tool])], {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: tool.name, callToolArgs },
        });

      it("exits 1 without calling the handler when a required arg is missing", async () => {
        const handler = jest.fn(async () => ({ content: [] }));
        const tool = makeTool({ name: "get-item", inputSchema: { id: z.string() }, handler });

        await expect(run(tool)).rejects.toThrow("process.exit(1)");

        expect(exitCode).toBe(1);
        expect(handler).not.toHaveBeenCalled();
        expect(consoleErrorOutput).toContain("Input validation error: Invalid arguments for tool get-item: ");
        expect(consoleErrorOutput).toContain("id");
      });

      it("exits 1 when an arg has the wrong type", async () => {
        const handler = jest.fn(async () => ({ content: [] }));
        const tool = makeTool({ name: "get-item", inputSchema: { id: z.string() }, handler });

        await expect(run(tool, '{"id":123}')).rejects.toThrow("process.exit(1)");

        expect(handler).not.toHaveBeenCalled();
        expect(consoleErrorOutput).toContain("Input validation error");
      });

      it("exits 1 with a readable message when --call-args is not an object", async () => {
        const handler = jest.fn(async () => ({ content: [] }));
        const tool = makeTool({ name: "get-item", inputSchema: { id: z.string() }, handler });

        await expect(run(tool, "[]")).rejects.toThrow("process.exit(1)");

        expect(handler).not.toHaveBeenCalled();
        expect(consoleErrorOutput).toContain("Input validation error: Invalid arguments for tool get-item: ");
        expect(consoleErrorOutput).toMatch(/expected object/i);
      });

      it("passes parsed data to the handler so defaults apply", async () => {
        let receivedArgs: unknown;
        const tool = makeTool({
          name: "list-items",
          inputSchema: { id: z.string(), take: z.number().default(10) },
          handler: async (args: unknown) => {
            receivedArgs = args;
            return { content: [] };
          },
        });

        await expect(run(tool, '{"id":"abc"}')).rejects.toThrow("process.exit(0)");

        expect(receivedArgs).toEqual({ id: "abc", take: 10 });
      });

      it("warns about keys the schema doesn't declare and still calls the handler", async () => {
        let receivedArgs: unknown;
        const tool = makeTool({
          name: "create-form",
          inputSchema: {
            name: z.string(),
            fields: z.array(z.object({ label: z.string(), required: z.boolean().optional() })),
          },
          handler: async (args: unknown) => {
            receivedArgs = args;
            return { content: [] };
          },
        });

        await expect(
          run(tool, '{"name":"Contact","colour":"red","fields":[{"label":"Email","mandatory":true}]}'),
        ).rejects.toThrow("process.exit(0)");

        expect(consoleErrorOutput).toContain(
          "Warning: ignoring argument(s) not in the input schema for tool create-form: colour, fields[0].mandatory.",
        );
        expect(consoleErrorOutput).toContain("--describe-tool create-form");
        expect(receivedArgs).toEqual({ name: "Contact", fields: [{ label: "Email" }] });
      });

      it("prints no warning when every key is declared", async () => {
        const tool = makeTool({
          name: "get-item",
          inputSchema: { id: z.string() },
          handler: async () => ({ content: [] }),
        });

        await expect(run(tool, '{"id":"abc"}')).rejects.toThrow("process.exit(0)");

        expect(consoleErrorOutput).not.toContain("Warning:");
      });

      it("accepts a ZodType input schema", async () => {
        let receivedArgs: unknown;
        const tool = makeTool({
          name: "get-item",
          inputSchema: z.object({ id: z.string() }),
          handler: async (args: unknown) => {
            receivedArgs = args;
            return { content: [] };
          },
        });

        await expect(run(tool, '{"id":"abc"}')).rejects.toThrow("process.exit(0)");

        expect(receivedArgs).toEqual({ id: "abc" });
      });

      it("exits 1 without an unhandled rejection when a schema refine throws", async () => {
        const handler = jest.fn(async () => ({ content: [] }));
        const tool = makeTool({
          name: "get-item",
          inputSchema: {
            id: z.string().refine(() => {
              throw new Error("refine exploded");
            }),
          },
          handler,
        });

        await expect(run(tool, '{"id":"abc"}')).rejects.toThrow("process.exit(1)");

        expect(exitCode).toBe(1);
        expect(handler).not.toHaveBeenCalled();
        expect(consoleErrorOutput).toContain("Tool 'get-item' failed: refine exploded");
      });

      // The CLI re-implements McpServer.validateToolInput (it's private); this
      // catches the two drifting apart when @modelcontextprotocol/sdk is upgraded.
      // Non-object args aren't covered: MCP rejects them at the protocol layer.
      it.each([
        ["a missing required arg", undefined],
        ["a wrongly typed arg", '{"id":123}'],
        ["several failing args", '{"id":123,"take":"x"}'],
      ])("prints the same validation message as the MCP path for %s", async (_label, callToolArgs) => {
        const inputSchema = { id: z.string(), take: z.number().default(10) };
        const handler = async () => ({ content: [] as Array<{ type: "text"; text: string }> });

        const server = new McpServer({ name: "test-server", version: "1.0.0" });
        server.registerTool("get-item", { inputSchema }, handler);
        const client = new Client({ name: "test-client", version: "1.0.0" });
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
        let mcpMessage: string;
        try {
          const result = await client.callTool({
            name: "get-item",
            arguments: callToolArgs === undefined ? {} : JSON.parse(callToolArgs),
          });
          expect(result.isError).toBe(true);
          mcpMessage = (result.content as Array<{ text: string }>)[0].text;
        } finally {
          await client.close();
          await server.close();
        }

        await expect(
          run(makeTool({ name: "get-item", inputSchema, handler }), callToolArgs),
        ).rejects.toThrow("process.exit(1)");

        // McpError prefixes its own "MCP error <code>: "; the rest must match
        expect(mcpMessage).toMatch(/Input validation error: /);
        expect(consoleErrorOutput.trim()).toBe(
          mcpMessage.slice(mcpMessage.indexOf("Input validation error: ")),
        );
      });

      it("calls the handler when the tool has no inputSchema and no args", async () => {
        const handler = jest.fn(async () => ({ content: [] }));
        const tool = makeTool({ name: "ping", inputSchema: undefined, handler });

        await expect(run(tool)).rejects.toThrow("process.exit(0)");

        expect(handler).toHaveBeenCalledTimes(1);
      });
    });

    it("defaults to empty args when --call-args not provided", async () => {
      let receivedArgs: unknown;
      const callableTool = makeTool({
        name: "list-items",
        handler: async (args: unknown) => {
          receivedArgs = args;
          return { content: [{ type: "text" as const, text: "{}" }] };
        },
      });
      const cols = [makeCollection("items", [callableTool])];

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "list-items" },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(receivedArgs).toEqual({});
    });
  });

  describe("--call-args-file", () => {
    const writtenFiles: string[] = [];

    function writeTempJsonFile(contents: string): string {
      const filePath = join(tmpdir(), `call-args-file-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(filePath, contents, "utf-8");
      writtenFiles.push(filePath);
      return filePath;
    }

    afterEach(() => {
      while (writtenFiles.length > 0) {
        const filePath = writtenFiles.pop();
        if (filePath) {
          try {
            unlinkSync(filePath);
          } catch {
            // ignore cleanup errors
          }
        }
      }
    });

    it("reads args from a file", async () => {
      let receivedArgs: unknown;
      const callableTool = makeTool({
        name: "get-item",
        inputSchema: { id: z.string(), description: z.string().optional(), nested: z.object({ count: z.number() }).optional() },
        handler: async (args: { id: string }) => {
          receivedArgs = args;
          return { content: [{ type: "text" as const, text: JSON.stringify({ id: args.id, name: "Test" }) }] };
        },
      });
      const cols = [makeCollection("items", [callableTool])];
      const filePath = writeTempJsonFile(JSON.stringify({ id: "from-file" }));

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgsFile: filePath },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      expect(receivedArgs).toEqual({ id: "from-file" });
    });

    it("exits 1 when both --call-args and --call-args-file are given", async () => {
      const filePath = writeTempJsonFile(JSON.stringify({ id: "from-file" }));

      await expect(
        handleCliCommands(collections, {
          cliFlags: {
            listTools: false,
            generateContext: false,
            debugConfig: false,
            callTool: "get-item",
            callToolArgs: '{"id":"abc"}',
            callToolArgsFile: filePath,
          },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("--call-args");
      expect(consoleErrorOutput).toContain("--call-args-file");
    });

    it("exits 1 when the file does not exist", async () => {
      const missingPath = join(tmpdir(), `call-args-file-test-missing-${Date.now()}.json`);

      await expect(
        handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgsFile: missingPath },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("--call-args-file");
      expect(consoleErrorOutput).toContain(missingPath);
    });

    it("exits 1 when the file contains invalid JSON", async () => {
      const filePath = writeTempJsonFile("not-json");

      await expect(
        handleCliCommands(collections, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgsFile: filePath },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("Invalid JSON");
      expect(consoleErrorOutput).toContain("--call-args-file");
    });

    it("exits 1 when --call-args-file is given but empty, instead of silently defaulting to {}", async () => {
      let handlerCalled = false;
      const callableTool = makeTool({
        name: "get-item",
        handler: async () => {
          handlerCalled = true;
          return { content: [{ type: "text" as const, text: "{}" }] };
        },
      });
      const cols = [makeCollection("items", [callableTool])];

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgsFile: "" },
        }),
      ).rejects.toThrow("process.exit(1)");

      expect(exitCode).toBe(1);
      expect(consoleErrorOutput).toContain("--call-args-file");
      expect(handlerCalled).toBe(false);
    });

    it("reads a large, multiline, non-ASCII payload from a file byte-for-byte", async () => {
      let receivedArgs: unknown;
      const callableTool = makeTool({
        name: "get-item",
        inputSchema: { id: z.string(), description: z.string().optional(), nested: z.object({ count: z.number() }).optional() },
        handler: async (args: unknown) => {
          receivedArgs = args;
          return { content: [{ type: "text" as const, text: "{}" }] };
        },
      });
      const cols = [makeCollection("items", [callableTool])];

      // Windows argv is limited to ~32KB and mangles non-ASCII/multiline content —
      // this is the exact scenario --call-args-file exists to fix (issue #287).
      const largeDescription = "line one\nline two, æøå ÆØÅ, emoji 🎉\n".repeat(500);
      const payload = { id: "from-file", description: largeDescription, nested: { count: 12345 } };
      const filePath = writeTempJsonFile(JSON.stringify(payload));

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgsFile: filePath },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      expect(receivedArgs).toEqual(payload);
      expect((receivedArgs as { description: string }).description.length).toBeGreaterThan(10000);
    });

    it("strips a leading UTF-8 BOM before parsing (common with Windows editors/Out-File)", async () => {
      let receivedArgs: unknown;
      const callableTool = makeTool({
        name: "get-item",
        inputSchema: { id: z.string(), description: z.string().optional(), nested: z.object({ count: z.number() }).optional() },
        handler: async (args: unknown) => {
          receivedArgs = args;
          return { content: [{ type: "text" as const, text: "{}" }] };
        },
      });
      const cols = [makeCollection("items", [callableTool])];
      const filePath = writeTempJsonFile("﻿" + JSON.stringify({ id: "from-file" }));

      await expect(
        handleCliCommands(cols, {
          cliFlags: { listTools: false, generateContext: false, debugConfig: false, callTool: "get-item", callToolArgsFile: filePath },
        }),
      ).rejects.toThrow("process.exit(0)");

      expect(exitCode).toBe(0);
      expect(receivedArgs).toEqual({ id: "from-file" });
    });
  });
});

