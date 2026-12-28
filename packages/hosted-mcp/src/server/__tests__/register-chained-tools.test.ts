import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import type { ToolCollectionExport, ToolModeDefinition } from "@umbraco-cms/mcp-server-sdk";
import type { HostedMcpEnv } from "../../types/env.js";
import type { AuthProps, ConsentChoices } from "../../types/auth.js";
import type { RegisterChainedToolsOptions } from "../register-chained-tools.js";
import type { TestTool } from "./tool-harness.js";

// ============================================================================
// Mocks
// ============================================================================

// Mock createFetchClientFromKV
const mockFetchClient = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.unstable_mockModule("../../http/umbraco-fetch-client.js", () => ({
  createFetchClientFromKV: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(mockFetchClient),
  createUmbracoFetchClient: jest.fn<(...args: unknown[]) => unknown>(),
  CAPTURE_RAW_HTTP_RESPONSE: { returnFullResponse: true },
}));

// Mock loadWorkerConfig
jest.unstable_mockModule("../../config/worker-config.js", () => ({
  loadWorkerConfig: jest.fn<(...args: unknown[]) => unknown>().mockReturnValue({}),
  loadSiteConfig: jest.fn<(...args: unknown[]) => unknown>(),
}));

// The admin config (env + site overrides) the main server resolved, when a
// test sets one; `undefined` makes the helper fall back to `loadWorkerConfig`.
const mockGetServerAdminConfig = jest.fn<(...args: unknown[]) => unknown>().mockReturnValue(undefined);

jest.unstable_mockModule("../create-server.js", () => ({
  getServerAdminConfig: mockGetServerAdminConfig,
  // The mock server was never built by `createPerRequestServer`, so it has no
  // session store values; the wrapper is then a pass-through.
  getServerSessionContext: jest.fn<(...args: unknown[]) => unknown>().mockReturnValue(undefined),
  withRequestSessionContext: (handler: unknown) => handler,
}));

// Track registered tools on the mock server
let registeredTools: Array<{ name: string; description: string; inputSchema: z.ZodObject<z.ZodRawShape> }> = [];

type McpServer = RegisterChainedToolsOptions["server"];

function createMockServer(): McpServer {
  registeredTools = [];
  return {
    registerTool: jest.fn((name: string, config: { description: string; inputSchema: z.ZodObject<z.ZodRawShape> }) => {
      registeredTools.push({ name, description: config.description, inputSchema: config.inputSchema });
    }),
  } as unknown as McpServer;
}

function createMockTool(
  name: string,
  slices: string[] = ["read"],
  inputSchema: Record<string, unknown> = {},
): TestTool {
  return {
    name,
    description: `Test tool: ${name}`,
    slices,
    inputSchema,
    handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  };
}

function createMockCollection(
  name: string,
  tools: TestTool[],
): ToolCollectionExport {
  return {
    metadata: {
      name,
      displayName: name,
      description: `Collection: ${name}`,
    },
    tools: () => tools,
  };
}

function createMockEnv(): HostedMcpEnv {
  return {
    UMBRACO_BASE_URL: "https://test.example.com",
    UMBRACO_OAUTH_CLIENT_ID: "test-client",
    COOKIE_ENCRYPTION_KEY: "0".repeat(64),
  } as unknown as HostedMcpEnv;
}

function createMockProps(overrides?: Partial<AuthProps>): AuthProps {
  return {
    umbracoTokenKey: "test-token-key",
    userId: "test-user",
    userName: "Test User",
    ...overrides,
  };
}

// ============================================================================
// Tests
// ============================================================================

describe("registerChainedTools", () => {
  let registerChainedTools: typeof import("../register-chained-tools.js").registerChainedTools;

  beforeEach(async () => {
    jest.clearAllMocks();
    registeredTools = [];
    mockFetchClient.mockResolvedValue({ sub: "test-user", name: "Test" });

    const mod = await import("../register-chained-tools.js");
    registerChainedTools = mod.registerChainedTools;
  });

  const notificationTool = createMockTool("get-notification");
  const analyticsTool = createMockTool("get-analytics-summary");

  const notificationCollection = createMockCollection("notification", [notificationTool]);
  const analyticsCollection = createMockCollection("analytics", [analyticsTool]);

  const demoModes: ToolModeDefinition[] = [
    { name: "alerts", displayName: "Alerts", description: "Notifications", collections: ["notification"] },
    { name: "reporting", displayName: "Reporting", description: "Analytics", collections: ["analytics"] },
  ];

  const chainedServer = {
    name: "demo",
    displayName: "Demo Add-On",
    modeRegistry: demoModes,
    collections: [notificationCollection, analyticsCollection],
    allModeNames: ["alerts", "reporting"] as readonly string[],
    allSliceNames: ["read", "list"] as readonly string[],
  };

  it("registers proxied tools from a chained server", async () => {
    const server = createMockServer();
    const count = await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer,
      fetchUser: false,
    });

    expect(count).toBe(2);
    expect(server.registerTool).toHaveBeenCalledTimes(2);
    expect(registeredTools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["demo--get-notification", "demo--get-analytics-summary"]),
    );
  });

  it("registers a proxied tool with its real parameters, not an empty schema", async () => {
    // Regression test: proxied tools used to be registered with
    // z.object({}).passthrough() regardless of their real inputSchema, so
    // the calling client saw zero declared parameters and never sent
    // required arguments (see umbraco/Umbraco-MCP-Base chained-tool
    // schema bug).
    const toolWithArgs = createMockTool("get-notification", ["read"], {
      id: z.string().describe("Notification ID"),
    });
    const server = createMockServer();

    await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer: {
        ...chainedServer,
        collections: [createMockCollection("notification", [toolWithArgs])],
      },
      fetchUser: false,
    });

    const registered = registeredTools.find((t) => t.name === "demo--get-notification");
    expect(registered).toBeDefined();
    expect(Object.keys(registered!.inputSchema.shape)).toEqual(["id"]);
    expect(() => registered!.inputSchema.parse({})).toThrow();
    expect(registered!.inputSchema.parse({ id: "n-1" })).toEqual({ id: "n-1" });
  });

  it("filters by consent mode selections", async () => {
    const server = createMockServer();
    const consent: ConsentChoices = {
      chainedModeSelections: { demo: ["alerts"] },
    };

    const count = await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps({ consentChoices: consent }),
      chainedServer,
      fetchUser: false,
    });

    // Only notification collection is in "alerts" mode
    expect(count).toBe(1);
    expect(registeredTools[0].name).toBe("demo--get-notification");
  });

  it("returns 0 when no chained modes selected", async () => {
    const server = createMockServer();
    const consent: ConsentChoices = {
      selectedModes: ["content"],
      // No chainedModeSelections for "demo" → sentinel __none__
    };

    const count = await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps({ consentChoices: consent }),
      chainedServer,
      fetchUser: false,
    });

    expect(count).toBe(0);
    expect(server.registerTool).not.toHaveBeenCalled();
  });

  describe("admin boundary", () => {
    const readAndListServer = {
      name: "demo",
      displayName: "Demo Add-On",
      modeRegistry: [{ name: "all", displayName: "All", description: "", collections: ["things"] }],
      collections: [
        createMockCollection("things", [
          createMockTool("get-thing", ["read"]),
          createMockTool("list-things", ["list"]),
          createMockTool("delete-thing", ["delete"]),
        ]),
      ],
      allModeNames: ["all"] as readonly string[],
      allSliceNames: ["read", "list", "delete"] as readonly string[],
    };
    const selectAll = { chainedModeSelections: { demo: ["all"] } };

    async function registered(consent: ConsentChoices): Promise<string[]> {
      await registerChainedTools({
        server: createMockServer(),
        env: createMockEnv(),
        props: createMockProps({ consentChoices: consent }),
        chainedServer: readAndListServer,
        fetchUser: false,
      });
      return registeredTools.map((t) => t.name).sort();
    }

    afterEach(() => {
      mockGetServerAdminConfig.mockReturnValue(undefined);
    });

    it("narrows the admin's slices with the user's, never replaces them", async () => {
      mockGetServerAdminConfig.mockReturnValue({ includeSlices: ["read", "list"] });
      expect(await registered({ ...selectAll, selectedSlices: ["list", "delete"] })).toEqual([
        "demo--list-things",
      ]);
    });

    it("registers nothing when the user's slices share nothing with the admin's", async () => {
      mockGetServerAdminConfig.mockReturnValue({ includeSlices: ["read", "list"] });
      expect(await registered({ ...selectAll, selectedSlices: ["delete"] })).toEqual([]);
    });

    it("applies the user's slices when the admin set none", async () => {
      expect(await registered({ ...selectAll, selectedSlices: ["delete"] })).toEqual([
        "demo--delete-thing",
      ]);
    });

    it("starts from the main server's admin config, including site overrides", async () => {
      // e.g. a site that excludes the delete slice; the env config (mocked
      // as empty above) knows nothing about it.
      mockGetServerAdminConfig.mockReturnValue({ excludeSlices: ["delete"] });
      expect(await registered(selectAll)).toEqual(["demo--get-thing", "demo--list-things"]);
    });
  });

  it("returns 0 on error without crashing", async () => {
    const server = createMockServer();
    // Pass a broken chainedServer with collections that will throw
    const brokenServer = {
      ...chainedServer,
      collections: [{
        metadata: { name: "broken", displayName: "Broken", description: "Broken" },
        tools: () => { throw new Error("Kaboom"); },
      }],
    };

    const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const count = await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer: brokenServer,
      fetchUser: false,
    });

    expect(count).toBe(0);
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("skips user fetch when fetchUser is false", async () => {
    const { createFetchClientFromKV } = await import("../../http/umbraco-fetch-client.js");
    const server = createMockServer();

    await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer,
      fetchUser: false,
    });

    expect(createFetchClientFromKV).not.toHaveBeenCalled();
  });

  it("fetches user by default", async () => {
    const { createFetchClientFromKV } = await import("../../http/umbraco-fetch-client.js");
    const server = createMockServer();

    await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer,
    });

    expect(createFetchClientFromKV).toHaveBeenCalledWith(
      expect.anything(),
      "test-token-key",
    );
  });

  it("gives chained tools a user with no sections or groups when the user can't be fetched", async () => {
    mockFetchClient.mockRejectedValue(new Error("Umbraco unavailable"));
    const seenUsers: unknown[] = [];
    // A collection that only exposes its tool to users with the content section.
    const gatedCollection: ToolCollectionExport = {
      metadata: { name: "notification", displayName: "notification", description: "Gated" },
      tools: (user) => {
        seenUsers.push(user);
        return user.allowedSections.includes("content") ? [notificationTool] : [];
      },
    };
    const server = createMockServer();

    const count = await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer: { ...chainedServer, collections: [gatedCollection, analyticsCollection] },
    });

    expect(seenUsers.length).toBeGreaterThan(0);
    for (const user of seenUsers) {
      expect(user).toEqual({ allowedSections: [], userGroupIds: [] });
    }
    expect(registeredTools.map((tool) => tool.name)).not.toContain("demo--get-notification");
    expect(count).toBe(1);
  });

  it("passes clientFactory to in-process server registration", async () => {
    const server = createMockServer();
    const mockClientFactory = jest.fn(() => ({ someClient: true }));

    const count = await registerChainedTools({
      server,
      env: createMockEnv(),
      props: createMockProps(),
      chainedServer: { ...chainedServer, clientFactory: mockClientFactory },
      fetchUser: false,
    });

    // Tools should still be registered (clientFactory is passed through, not called here)
    expect(count).toBe(2);
  });

  describe("strictToolArguments", () => {
    /** Registers one chained tool and calls it, through its proxy, with an undeclared key. */
    async function callWithTypo(options: { strictToolArguments?: boolean }) {
      const handler = jest
        .fn<(args: unknown, extra: unknown) => Promise<{ content: Array<{ type: "text"; text: string }> }>>()
        .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      const tool: TestTool = { ...createMockTool("get-notification", ["read"], { id: z.string() }), handler };
      const server = createMockServer();
      await registerChainedTools({
        server,
        env: createMockEnv(),
        props: createMockProps(),
        chainedServer: {
          ...chainedServer,
          collections: [createMockCollection("notification", [tool])],
          ...options,
        },
        fetchUser: false,
      });
      const proxy = (server.registerTool as unknown as jest.Mock).mock.calls[0][2] as (
        args: Record<string, unknown>,
        extra: unknown,
      ) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>;
      return { result: await proxy({ id: "n-1", idd: "typo" }, {}), handler };
    }

    it("reaches the chained connection, which rejects an undeclared key", async () => {
      const { result, handler } = await callWithTypo({ strictToolArguments: true });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("idd");
      expect(handler).not.toHaveBeenCalled();
    });

    it("is off when not set", async () => {
      const { result, handler } = await callWithTypo({});

      expect(result.isError).toBeFalsy();
      expect(handler).toHaveBeenCalledWith({ id: "n-1" }, expect.anything());
    });
  });

  describe("behind a router", () => {
    it("registers nothing, and reads nothing, for a session started through a router host", async () => {
      const server = createMockServer();
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        const count = await registerChainedTools({
          server,
          env: createMockEnv(),
          props: createMockProps({ viaRouter: true }),
          chainedServer,
        });

        expect(count).toBe(0);
        expect(server.registerTool).not.toHaveBeenCalled();
        const { createFetchClientFromKV } = await import("../../http/umbraco-fetch-client.js");
        expect(createFetchClientFromKV).not.toHaveBeenCalled();
        expect(String(logSpy.mock.calls[0]?.[0])).toContain("not chaining demo tools");
      } finally {
        logSpy.mockRestore();
      }
    });

    it("registers nothing, without an error, when a router session has no router store bound", async () => {
      const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        const count = await registerChainedTools({
          server: createMockServer(),
          env: { ...createMockEnv(), OAUTH_KV: { name: "own" } as unknown as KVNamespace } as HostedMcpEnv,
          props: createMockProps({ viaRouter: true }),
          chainedServer,
        });

        expect(count).toBe(0);
        const { createFetchClientFromKV } = await import("../../http/umbraco-fetch-client.js");
        expect(createFetchClientFromKV).not.toHaveBeenCalled();
        // Skipped before any store is chosen, so the missing binding never matters here.
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
        logSpy.mockRestore();
      }
    });

    it("still chains for a session on the Worker's own address, using its own store", async () => {
      const ownStore = { name: "own" } as unknown as KVNamespace;
      const env = { ...createMockEnv(), OAUTH_KV: ownStore, OAUTH_KV_SHARED: {} as KVNamespace } as HostedMcpEnv;

      const count = await registerChainedTools({
        server: createMockServer(),
        env,
        props: createMockProps({ viaRouter: false }),
        chainedServer,
      });

      expect(count).toBe(2);
      const { createFetchClientFromKV } = await import("../../http/umbraco-fetch-client.js");
      expect(((createFetchClientFromKV as jest.Mock).mock.calls[0][0] as HostedMcpEnv).OAUTH_KV).toBe(ownStore);
    });
  });
});
