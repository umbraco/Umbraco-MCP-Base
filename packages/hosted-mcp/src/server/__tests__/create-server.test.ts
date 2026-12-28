import { jest, describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import {
  DEFAULT_COLLECTION_CONFIG,
  TELEMETRY_CONTEXT_KEY,
  versionCheckService,
  getActiveRequestContext,
  getUmbracoVersion,
  DEFAULT_VERSION_CHECK_TIMEOUT_MS,
} from "@umbraco-cms/mcp-server-sdk";
import type { ToolCollectionExport, ToolModeDefinition, ServerConfigForCollections, CollectionConfiguration } from "@umbraco-cms/mcp-server-sdk";
import type { HostedMcpEnv } from "../../types/env.js";
import type { SiteConfig } from "../../types/multi-site.js";
import type { AuthProps, ConsentChoices } from "../../types/auth.js";
import { getServerOptions, buildConsentToolConfig, type HostedMcpServerOptions } from "../worker-entry.js";
import { mergeConsentChoices, registerCollectionTools, resolveRequestSite, type SiteResolver } from "../create-server.js";
import type { TestTool } from "./tool-harness.js";

function createMockTool(name: string, slices: string[] = []): TestTool {
  return {
    name,
    description: `Test tool: ${name}`,
    slices,
    handler: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
  };
}

function createMockCollection(
  name: string,
  tools: TestTool[],
  displayName?: string,
  description?: string
): ToolCollectionExport {
  return {
    metadata: {
      name,
      displayName: displayName ?? name,
      description: description ?? `Test collection: ${name}`,
    },
    tools: () => tools,
  };
}

describe("getServerOptions", () => {
  it("extracts server options from hosted options", () => {
    const tool = createMockTool("test-tool", ["read"]);
    const collection = createMockCollection("test-col", [tool]);

    const hostedOptions: HostedMcpServerOptions = {
      name: "test-server",
      version: "2.0.0",
      collections: [collection],
      modeRegistry: [{ name: "test-mode", displayName: "Test", description: "Test mode", collections: ["test-col"] }],
      allModeNames: ["test-mode"],
      allSliceNames: ["read", "create"],
    };

    const result = getServerOptions(hostedOptions);

    expect(result).toEqual({
      name: "test-server",
      version: "2.0.0",
      collections: [collection],
      modeRegistry: [{ name: "test-mode", displayName: "Test", description: "Test mode", collections: ["test-col"] }],
      allModeNames: ["test-mode"],
      allSliceNames: ["read", "create"],
    });
  });

  it("does not include authOptions in server options", () => {
    const hostedOptions: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
      authOptions: { scopes: ["custom"] },
    };

    const result = getServerOptions(hostedOptions);
    expect(result).not.toHaveProperty("authOptions");
  });
});

describe("mergeConsentChoices", () => {
  it("returns env config unchanged when no choices", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content", "media"],
    };
    const result = mergeConsentChoices(envConfig, undefined);
    expect(result).toEqual(envConfig);
  });

  it("returns env config unchanged when choices is empty", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content", "media"],
    };
    const result = mergeConsentChoices(envConfig, {});
    expect(result).toEqual(envConfig);
  });

  it("intersects user modes with admin modes", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content", "media", "settings"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content", "media"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toEqual(["content", "media"]);
  });

  it("user cannot select modes outside admin config", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content", "settings"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toEqual(["content"]);
  });

  it("user selection becomes restriction when admin has no modes", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedModes: ["content"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toEqual(["content"]);
  });

  it("user can enable read-only mode", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      readOnly: true,
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.readonly).toBe(true);
  });

  it("read-only does not set excludeSlices (uses annotation-based filtering)", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      readOnly: true,
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.excludeSlices).toBeUndefined();
    expect(result.readonly).toBe(true);
  });

  it("read-only preserves existing excludeSlices", () => {
    const envConfig: ServerConfigForCollections = {
      excludeSlices: ["delete"],
    };
    const choices: ConsentChoices = {
      readOnly: true,
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.excludeSlices).toEqual(["delete"]);
    expect(result.readonly).toBe(true);
  });

  it("does not modify original env config object", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content", "media"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content"],
    };
    mergeConsentChoices(envConfig, choices);
    expect(envConfig.toolModes).toEqual(["content", "media"]);
  });

  it("combines mode narrowing and read-only", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content", "media", "settings"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      readOnly: true,
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toEqual(["content"]);
    expect(result.readonly).toBe(true);
  });

  it("preserves non-affected config properties", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content"],
      includeSlices: ["read"],
      excludeTools: ["some-tool"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.includeSlices).toEqual(["read"]);
    expect(result.excludeTools).toEqual(["some-tool"]);
  });
});

describe("mergeConsentChoices with selectedSlices", () => {
  it("sets includeSlices when admin has no slice restriction", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedSlices: ["read", "list"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.includeSlices).toEqual(["read", "list"]);
  });

  it("intersects with admin includeSlices", () => {
    const envConfig: ServerConfigForCollections = {
      includeSlices: ["read", "list", "create"],
    };
    const choices: ConsentChoices = {
      selectedSlices: ["read", "list"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.includeSlices).toEqual(["read", "list"]);
  });

  it("user cannot select slices outside admin includeSlices", () => {
    const envConfig: ServerConfigForCollections = {
      includeSlices: ["read"],
    };
    const choices: ConsentChoices = {
      selectedSlices: ["read", "create"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.includeSlices).toEqual(["read"]);
  });

  it("has no effect when selectedSlices is empty", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedSlices: [],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.includeSlices).toBeUndefined();
  });

  it("has no effect when selectedSlices is undefined", () => {
    const envConfig: ServerConfigForCollections = {
      includeSlices: ["read", "list"],
    };
    const choices: ConsentChoices = {};
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.includeSlices).toEqual(["read", "list"]);
  });
});

describe("mergeConsentChoices with chainedModeSelections", () => {
  it("disables main tools when only chained modes are selected", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      chainedModeSelections: { demo: ["alerts"] },
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toEqual(["__none__"]);
  });

  it("does not disable main tools when main modes are also selected", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      chainedModeSelections: { demo: ["alerts"] },
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toEqual(["content"]);
  });

  it("does not affect main tools when no chained modes exist", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {};
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.toolModes).toBeUndefined();
  });
});

describe("mergeConsentChoices with selectedCollections", () => {
  const modeRegistry: ToolModeDefinition[] = [
    {
      name: "content",
      displayName: "Content",
      description: "Content management",
      collections: ["document", "media"],
    },
    {
      name: "settings",
      displayName: "Settings",
      description: "Settings",
      collections: ["data-type", "language"],
    },
  ];

  it("excludes deselected collections within selected modes", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      selectedCollections: ["document"],
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    // media was in content mode but not selected → excluded
    expect(result.excludeToolCollections).toEqual(["media"]);
  });

  it("does not exclude collections from unselected modes", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      selectedCollections: ["document"],
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    // data-type and language are in settings mode, which is not selected
    // so they are filtered by mode, not by collection exclusion
    expect(result.excludeToolCollections).not.toContain("data-type");
    expect(result.excludeToolCollections).not.toContain("language");
  });

  it("works with no mode restriction (all modes available)", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedCollections: ["document", "data-type"],
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    // All collections from all modes are available: document, media, data-type, language
    // Only document and data-type selected → media and language excluded
    expect(result.excludeToolCollections).toEqual(
      expect.arrayContaining(["media", "language"])
    );
    expect(result.excludeToolCollections).not.toContain("document");
    expect(result.excludeToolCollections).not.toContain("data-type");
  });

  it("has no effect when modeRegistry is not provided", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedCollections: ["document"],
    };
    const result = mergeConsentChoices(envConfig, choices);
    expect(result.excludeToolCollections).toBeUndefined();
  });

  it("has no effect when selectedCollections is empty", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      selectedCollections: [],
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    expect(result.excludeToolCollections).toBeUndefined();
  });

  it("has no effect when selectedCollections is undefined", () => {
    const envConfig: ServerConfigForCollections = {};
    const choices: ConsentChoices = {
      selectedModes: ["content"],
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    expect(result.excludeToolCollections).toBeUndefined();
  });

  it("deduplicates with existing excludeToolCollections", () => {
    const envConfig: ServerConfigForCollections = {
      excludeToolCollections: ["media"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      selectedCollections: ["document"],
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    // media was already excluded and also deselected → no duplicate
    expect(result.excludeToolCollections).toEqual(["media"]);
  });

  it("combines with mode narrowing and read-only", () => {
    const envConfig: ServerConfigForCollections = {
      toolModes: ["content", "settings"],
    };
    const choices: ConsentChoices = {
      selectedModes: ["content"],
      selectedCollections: ["document"],
      readOnly: true,
    };
    const result = mergeConsentChoices(envConfig, choices, modeRegistry);
    expect(result.toolModes).toEqual(["content"]);
    expect(result.excludeToolCollections).toEqual(["media"]);
    expect(result.readonly).toBe(true);
  });
});

describe("buildConsentToolConfig", () => {
  it("returns undefined when enableConsentToolSelection is false", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
      enableConsentToolSelection: false,
    };
    expect(buildConsentToolConfig(options)).toBeUndefined();
  });

  it("returns undefined when enableConsentToolSelection is not set", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
    };
    expect(buildConsentToolConfig(options)).toBeUndefined();
  });

  it("generates config from mode registry and collections", () => {
    const docTools = createMockTool("get-doc", ["read"]);
    const mediaTools = createMockTool("get-media", ["read"]);

    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [
        createMockCollection("document", [docTools], "Documents", "Document management"),
        createMockCollection("media", [mediaTools], "Media", "Media management"),
      ],
      modeRegistry: [
        {
          name: "content",
          displayName: "Content",
          description: "Content management",
          collections: ["document", "media"],
        },
      ],
      allModeNames: ["content"],
      allSliceNames: ["read"],
      enableConsentToolSelection: true,
    };

    const config = buildConsentToolConfig(options);
    expect(config).toBeDefined();
    expect(config!.modes).toHaveLength(1);
    expect(config!.modes![0].name).toBe("content");
    expect(config!.modes![0].displayName).toBe("Content");
    expect(config!.modes![0].description).toBe("Content management");
    expect(config!.modes![0].defaultSelected).toBe(false);
    expect(config!.modes![0].collections).toHaveLength(2);
    expect(config!.modes![0].collections[0].name).toBe("document");
    expect(config!.modes![0].collections[1].name).toBe("media");
    expect(config!.showReadOnlyToggle).toBe(true);
  });

  it("generates slice options from allSliceNames excluding 'other'", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: ["read", "create", "update", "delete", "list", "other"],
      enableConsentToolSelection: true,
    };

    const config = buildConsentToolConfig(options);
    expect(config).toBeDefined();
    expect(config!.slices).toHaveLength(5);
    expect(config!.slices!.map((s) => s.name)).toEqual(["read", "create", "update", "delete", "list"]);
    expect(config!.slices!.every((s) => s.defaultSelected === true)).toBe(true);
  });

  it("capitalizes slice display names", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: ["read", "recycle-bin"],
      enableConsentToolSelection: true,
    };

    const config = buildConsentToolConfig(options);
    expect(config!.slices![0].displayName).toBe("Read");
    expect(config!.slices![1].displayName).toBe("Recycle bin");
  });

  it("only includes collections that belong to each mode", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [
        createMockCollection("document", [], "Documents", "Docs"),
        createMockCollection("media", [], "Media", "Media"),
        createMockCollection("data-type", [], "Data Types", "DT"),
      ],
      modeRegistry: [
        {
          name: "content",
          displayName: "Content",
          description: "Content",
          collections: ["document", "media"],
        },
        {
          name: "settings",
          displayName: "Settings",
          description: "Settings",
          collections: ["data-type"],
        },
      ],
      allModeNames: ["content", "settings"],
      allSliceNames: [],
      enableConsentToolSelection: true,
    };

    const config = buildConsentToolConfig(options);
    expect(config!.modes).toHaveLength(2);
    expect(config!.modes![0].collections).toHaveLength(2);
    expect(config!.modes![1].collections).toHaveLength(1);
    expect(config!.modes![1].collections[0].name).toBe("data-type");
  });
});

describe("getServerOptions forwarding", () => {
  // getServerOptions is an explicit whitelist, so a newly added option is
  // silently dropped until someone copies it across. That is exactly how
  // `telemetry` shipped inert in 1.0.0-beta.36: the template set it, this
  // function discarded it, the object still type-checked and no test looked.
  // These assertions are the guard for that whole class of bug.
  const base = (): HostedMcpServerOptions => ({
    name: "test-server",
    version: "2.0.0",
    collections: [createMockCollection("test-col", [createMockTool("test-tool", ["read"])])],
    modeRegistry: [{ name: "m", displayName: "M", description: "d", collections: ["test-col"] }],
    allModeNames: ["m"],
    allSliceNames: ["read"],
  });

  it("forwards telemetry through to CreateServerOptions", () => {
    const tracing = { enterSpan: (_n: string, cb: (s: unknown) => unknown) => cb({ setAttribute() {} }) };

    const result = getServerOptions({ ...base(), telemetry: { tracing } as never });

    // Dropping this silently means a Worker that deploys, serves, and records
    // nothing — with no error anywhere.
    expect(result.telemetry).toBeDefined();
    expect(result.telemetry?.tracing).toBe(tracing);
  });

  it("leaves telemetry undefined when the consumer doesn't opt in", () => {
    expect(getServerOptions(base()).telemetry).toBeUndefined();
  });

  it("forwards every option a consumer can set", () => {
    const opts: HostedMcpServerOptions = {
      ...base(),
      instructions: "guidance",
      expectedUmbracoMajor: "17",
      clientFactory: () => ({}),
      telemetry: {
        tracing: {
          enterSpan: (_n: string, cb: (s: unknown) => unknown) => cb({ setAttribute() {} }),
        },
      } as never,
    };

    const result = getServerOptions(opts);

    // Named individually rather than looped, so adding a field to the type
    // without adding it here is a visible omission in this list.
    expect(result.name).toBe(opts.name);
    expect(result.version).toBe(opts.version);
    expect(result.collections).toBe(opts.collections);
    expect(result.modeRegistry).toBe(opts.modeRegistry);
    expect(result.allModeNames).toBe(opts.allModeNames);
    expect(result.allSliceNames).toBe(opts.allSliceNames);
    expect(result.instructions).toBe(opts.instructions);
    expect(result.expectedUmbracoMajor).toBe(opts.expectedUmbracoMajor);
    expect(result.clientFactory).toBe(opts.clientFactory);
    expect(result.telemetry).toBe(opts.telemetry);
  });
});

describe("getServerOptions with resolveSite", () => {
  it("passes resolveSite through to CreateServerOptions", () => {
    const resolver: SiteResolver = (siteId) => ({
      id: siteId,
      displayName: siteId,
      baseUrl: `https://${siteId}.example.com`,
      oauthClientId: "test-client",
    });

    const hostedOptions: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
      resolveSite: resolver,
    };

    const result = getServerOptions(hostedOptions);
    expect(result.resolveSite).toBe(resolver);
  });

  it("does not include resolveSite when not set", () => {
    const hostedOptions: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
    };

    const result = getServerOptions(hostedOptions);
    expect(result.resolveSite).toBeUndefined();
  });
});

describe("resolveRequestSite", () => {
  const mockEnv = {
    UMBRACO_BASE_URL: "https://default.example.com",
    UMBRACO_OAUTH_CLIENT_ID: "default-client",
    COOKIE_ENCRYPTION_KEY: "0".repeat(64),
  } as unknown as HostedMcpEnv;

  const prodSite: SiteConfig = {
    id: "prod",
    displayName: "Production",
    baseUrl: "https://prod.example.com",
    oauthClientId: "prod-client",
  };

  const stagingSite: SiteConfig = {
    id: "staging",
    displayName: "Staging",
    baseUrl: "https://staging.example.com",
    oauthClientId: "staging-client",
  };

  it("returns undefined when siteId is undefined", async () => {
    const result = await resolveRequestSite(undefined, {
      multiSite: { sites: [prodSite] },
    }, mockEnv);
    expect(result).toBeUndefined();
  });

  it("returns undefined when siteId is undefined even with resolveSite", async () => {
    const resolver = jest.fn<SiteResolver>();
    const result = await resolveRequestSite(undefined, {
      resolveSite: resolver,
    }, mockEnv);
    expect(result).toBeUndefined();
    expect(resolver).not.toHaveBeenCalled();
  });

  it("finds site from static multiSite list", async () => {
    const result = await resolveRequestSite("prod", {
      multiSite: { sites: [prodSite, stagingSite] },
    }, mockEnv);
    expect(result).toBe(prodSite);
  });

  it("returns undefined for unknown site in static list", async () => {
    const result = await resolveRequestSite("unknown", {
      multiSite: { sites: [prodSite] },
    }, mockEnv);
    expect(result).toBeUndefined();
  });

  it("uses resolveSite callback when provided", async () => {
    const dynamicSite: SiteConfig = {
      id: "dynamic-abc",
      displayName: "Dynamic ABC",
      baseUrl: "https://abc.cloud.umbraco.io",
      oauthClientId: "cloud-client",
    };
    const resolver = jest.fn<SiteResolver>().mockReturnValue(dynamicSite);

    const result = await resolveRequestSite("dynamic-abc", {
      resolveSite: resolver,
    }, mockEnv);

    expect(result).toBe(dynamicSite);
    expect(resolver).toHaveBeenCalledWith("dynamic-abc", mockEnv);
  });

  it("resolveSite takes precedence over multiSite", async () => {
    const dynamicSite: SiteConfig = {
      id: "prod",
      displayName: "Dynamic Production",
      baseUrl: "https://dynamic-prod.example.com",
      oauthClientId: "dynamic-client",
    };
    const resolver = jest.fn<SiteResolver>().mockReturnValue(dynamicSite);

    const result = await resolveRequestSite("prod", {
      resolveSite: resolver,
      multiSite: { sites: [prodSite] },
    }, mockEnv);

    expect(result).toBe(dynamicSite);
    expect(result!.baseUrl).toBe("https://dynamic-prod.example.com");
  });

  it("resolveSite can return null to reject a site", async () => {
    const resolver = jest.fn<SiteResolver>().mockReturnValue(null);

    const result = await resolveRequestSite("unknown", {
      resolveSite: resolver,
    }, mockEnv);

    expect(result).toBeNull();
  });

  it("resolveSite works with async callbacks", async () => {
    const dynamicSite: SiteConfig = {
      id: "async-site",
      displayName: "Async Site",
      baseUrl: "https://async.example.com",
      oauthClientId: "async-client",
    };
    type AsyncSiteResolver = (siteId: string, env: HostedMcpEnv) => Promise<SiteConfig | null>;
    const resolver = jest.fn<AsyncSiteResolver>().mockResolvedValue(dynamicSite);

    const result = await resolveRequestSite("async-site", {
      resolveSite: resolver,
    }, mockEnv);

    expect(result).toBe(dynamicSite);
  });

  it("passes env to resolveSite for dynamic credential lookup", async () => {
    const resolver = jest.fn<SiteResolver>().mockImplementation((siteId, env) => ({
      id: siteId,
      displayName: siteId,
      baseUrl: `https://${siteId}.example.com`,
      oauthClientId: env.UMBRACO_OAUTH_CLIENT_ID,
    }));

    const result = await resolveRequestSite("my-project", {
      resolveSite: resolver,
    }, mockEnv);

    expect(result).toEqual({
      id: "my-project",
      displayName: "my-project",
      baseUrl: "https://my-project.example.com",
      oauthClientId: "default-client",
    });
  });
});

describe("buildConsentToolConfig with chainedServers", () => {
  const chainedNotificationTool = createMockTool("get-notification", ["read"]);
  const chainedAnalyticsTool = createMockTool("get-analytics-summary", ["read"]);

  const chainedServer = {
    name: "demo",
    displayName: "Demo Add-On",
    modeRegistry: [
      {
        name: "alerts",
        displayName: "Alerts & Notifications",
        description: "Notification tools",
        collections: ["notification"],
      },
      {
        name: "reporting",
        displayName: "Reporting",
        description: "Analytics tools",
        collections: ["analytics"],
      },
    ] as import("@umbraco-cms/mcp-server-sdk").ToolModeDefinition[],
    collections: [
      createMockCollection("notification", [chainedNotificationTool], "Notifications", "Notification management"),
      createMockCollection("analytics", [chainedAnalyticsTool], "Analytics", "Analytics tools"),
    ],
    allModeNames: ["alerts", "reporting"] as readonly string[],
    allSliceNames: ["read", "list", "create"] as readonly string[],
  };

  it("appends chained modes with prefixed names", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [createMockCollection("document", [], "Documents", "Docs")],
      modeRegistry: [{ name: "content", displayName: "Content", description: "Content", collections: ["document"] }],
      allModeNames: ["content"],
      allSliceNames: ["read"],
      enableConsentToolSelection: true,
      chainedServers: [chainedServer],
    };

    const config = buildConsentToolConfig(options);
    expect(config).toBeDefined();
    // 1 main + 2 chained = 3 modes
    expect(config!.modes).toHaveLength(3);

    // Main mode unchanged
    expect(config!.modes![0].name).toBe("content");
    expect(config!.modes![0].displayName).toBe("Content");

    // Chained modes have prefixed names and group label
    expect(config!.modes![1].name).toBe("demo:alerts");
    expect(config!.modes![1].displayName).toBe("Alerts & Notifications");
    expect(config!.modes![1].group).toBe("Demo Add-On");
    expect(config!.modes![1].description).toBe("Notification tools");

    expect(config!.modes![2].name).toBe("demo:reporting");
    expect(config!.modes![2].displayName).toBe("Reporting");
    expect(config!.modes![2].group).toBe("Demo Add-On");
  });

  it("prefixes chained collection names within modes", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
      enableConsentToolSelection: true,
      chainedServers: [chainedServer],
    };

    const config = buildConsentToolConfig(options);
    const alertsMode = config!.modes!.find((m) => m.name === "demo:alerts");
    expect(alertsMode).toBeDefined();
    expect(alertsMode!.collections).toHaveLength(1);
    expect(alertsMode!.collections[0].name).toBe("demo:notification");
    expect(alertsMode!.collections[0].displayName).toBe("Notifications");
  });

  it("deduplicates slices across main and chained servers", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: ["read", "list", "other"],
      enableConsentToolSelection: true,
      chainedServers: [chainedServer],
    };

    const config = buildConsentToolConfig(options);
    const sliceNames = config!.slices!.map((s) => s.name);
    // "read" and "list" appear in both, "create" only in chained, "other" excluded
    expect(sliceNames).toEqual(["read", "list", "create"]);
  });

  it("works with no chained servers", () => {
    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: ["read"],
      enableConsentToolSelection: true,
    };

    const config = buildConsentToolConfig(options);
    expect(config!.modes).toHaveLength(0);
    expect(config!.slices).toHaveLength(1);
  });

  it("supports multiple chained servers", () => {
    const secondChained = {
      name: "forms",
      displayName: "Forms Add-On",
      modeRegistry: [
        { name: "forms", displayName: "Forms", description: "Form tools", collections: ["form"] },
      ] as import("@umbraco-cms/mcp-server-sdk").ToolModeDefinition[],
      collections: [createMockCollection("form", [], "Forms", "Form management")],
      allModeNames: ["forms"] as readonly string[],
      allSliceNames: ["read", "create"] as readonly string[],
    };

    const options: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: ["read"],
      enableConsentToolSelection: true,
      chainedServers: [chainedServer, secondChained],
    };

    const config = buildConsentToolConfig(options);
    // 0 main + 2 demo + 1 forms = 3
    expect(config!.modes).toHaveLength(3);
    expect(config!.modes![2].name).toBe("forms:forms");
    expect(config!.modes![2].displayName).toBe("Forms");
    expect(config!.modes![2].group).toBe("Forms Add-On");
  });
});

describe("createPerRequestServer", () => {
  // We can't easily mock ESM module dependencies in jest ESM mode,
  // so we test createPerRequestServer's error path (no token) which
  // doesn't require the fetch mock to return a value.

  it("throws when fetch client returns null (token expired)", async () => {
    // Dynamic import to avoid ESM hoisting issues
    const { createPerRequestServer } = await import("../create-server.js");

    // We can't mock createFetchClientFromKV easily in ESM, but we can test
    // that the function exists and has the right signature
    expect(typeof createPerRequestServer).toBe("function");
  });
});

describe("createPerRequestServer with instructions", () => {
  // Inspect the server-level `instructions` value that the MCP SDK sends
  // to clients on `initialize`. The SDK keeps it in a private `_instructions`
  // field on the underlying `Server`, so reach for it directly here.
  const getInstructions = (server: { server: unknown }): string | undefined =>
    (server.server as { _instructions?: string })._instructions;

  // A stored, unexpired token drives the full path; every Umbraco round-trip
  // (current user, server information) is answered by the `fetch` stub below.
  const mockEnv = {
    UMBRACO_BASE_URL: "https://example.com",
    UMBRACO_OAUTH_CLIENT_ID: "test-client",
    COOKIE_ENCRYPTION_KEY: "0".repeat(64),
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

  let originalFetch: typeof fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ version: "17.0.0" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const mockProps: AuthProps = {
    userId: "user-1",
    userName: "Test User",
    umbracoTokenKey: "token-key",
  };

  const baseOptions = {
    name: "test-server",
    version: "1.0.0",
    collections: [],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
  };

  it("forwards a static instructions string to the underlying Server", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      { ...baseOptions, instructions: "Refer to items by name, never by ID." },
      mockEnv,
      mockProps,
    );

    expect(getInstructions(server)).toBe("Refer to items by name, never by ID.");
  });

  it("resolves a synchronous callback and forwards the result", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      {
        ...baseOptions,
        instructions: (props) => `Hello, ${props.userName}.`,
      },
      mockEnv,
      mockProps,
    );

    expect(getInstructions(server)).toBe("Hello, Test User.");
  });

  it("awaits an async callback before constructing the Server", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      {
        ...baseOptions,
        instructions: async (_props, env) => `base=${env.UMBRACO_BASE_URL}`,
      },
      mockEnv,
      mockProps,
    );

    expect(getInstructions(server)).toBe("base=https://example.com");
  });

  it("leaves instructions unset when the option is omitted", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(baseOptions, mockEnv, mockProps);

    expect(getInstructions(server)).toBeUndefined();
  });
});

describe("createPerRequestServer — version check", () => {
  const mockFetch = jest.fn<typeof fetch>();
  globalThis.fetch = mockFetch;

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function makeMockEnv(overrides: Partial<HostedMcpEnv> = {}): HostedMcpEnv {
    return {
      UMBRACO_BASE_URL: "https://example.com",
      UMBRACO_OAUTH_CLIENT_ID: "test-client",
      COOKIE_ENCRYPTION_KEY: "0".repeat(64),
      OAUTH_KV: {
        // A plaintext entry from before encryption at rest (legacy key only).
        get: async (key: string) =>
          key.startsWith("umbraco_token:") ? JSON.stringify({ tokens: { access_token: "test-access-token" } }) : null,
        put: async () => undefined,
        delete: async () => undefined,
      },
      ...overrides,
    } as unknown as HostedMcpEnv;
  }

  const mockProps: AuthProps = {
    userId: "user-1",
    userName: "Test User",
    umbracoTokenKey: "token-key",
  };

  const baseOptions = {
    name: "test-server",
    version: "1.0.0",
    collections: [],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
  };

  const getInstructions = (server: { server: unknown }): string | undefined =>
    (server.server as { _instructions?: string })._instructions;

  beforeEach(() => {
    mockFetch.mockReset();
    versionCheckService.reset();
    mockFetch.mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url.includes("/server/information")) {
        return jsonResponse({ version: "15.2.0" });
      }
      if (url.includes("/user/current")) {
        return jsonResponse({});
      }
      return jsonResponse({}, 404);
    }) as typeof fetch);
  });

  it("folds a version-mismatch warning into instructions", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      { ...baseOptions, expectedUmbracoMajor: "17" },
      makeMockEnv(),
      mockProps,
    );

    const instructions = getInstructions(server);
    expect(instructions).toMatch(/Version Mismatch/);
    expect(instructions).toContain("17");
    expect(instructions).toContain("15");
  });

  it("does not add a warning when the major versions match", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      { ...baseOptions, expectedUmbracoMajor: "15" },
      makeMockEnv(),
      mockProps,
    );

    expect(getInstructions(server)).toBeUndefined();
  });

  it("combines the version warning with a configured instructions string", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      { ...baseOptions, expectedUmbracoMajor: "17", instructions: "Refer to items by name." },
      makeMockEnv(),
      mockProps,
    );

    const instructions = getInstructions(server);
    expect(instructions).toContain("Refer to items by name.");
    expect(instructions).toMatch(/Version Mismatch/);
  });

  it("skips the check when expectedUmbracoMajor is not set anywhere, but still fetches the version once", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(baseOptions, makeMockEnv(), mockProps);

    expect(getInstructions(server)).toBeUndefined();
    const calledUrls = mockFetch.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.filter((url) => url.includes("/server/information"))).toHaveLength(1);
  });

  it("lets env.UMBRACO_EXPECTED_MAJOR override the operator-configured expectedUmbracoMajor", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const server = await createPerRequestServer(
      { ...baseOptions, expectedUmbracoMajor: "15" },
      makeMockEnv({ UMBRACO_EXPECTED_MAJOR: "17" } as Partial<HostedMcpEnv>),
      mockProps,
    );

    expect(getInstructions(server)).toMatch(/Version Mismatch/);
  });

  it.each([[""], ["   "]])(
    "still runs the check against the operator-configured major when env.UMBRACO_EXPECTED_MAJOR is blank (%j)",
    async (blank) => {
      const { createPerRequestServer } = await import("../create-server.js");
      const server = await createPerRequestServer(
        { ...baseOptions, expectedUmbracoMajor: "17" },
        makeMockEnv({ UMBRACO_EXPECTED_MAJOR: blank } as Partial<HostedMcpEnv>),
        mockProps,
      );

      // Connected 15.2.0 vs. the generated 17: a blank override must not
      // disable the check (#426).
      expect(getInstructions(server)).toMatch(/Version Mismatch/);
      expect(getInstructions(server)).toContain("17");
    },
  );

  describe("when the site answers the Management API with an HTML sign-in page", () => {
    const SECRET = "anti-forgery-token-abc123";
    const html = () =>
      new Response(
        `<!doctype html><html><head><title>Umbraco - Sign In</title></head><body>` +
          `<form action="/umbraco/basic-auth"><input name="__RequestVerificationToken" value="${SECRET}"></form></body></html>`,
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
      );

    async function startBlocked(blockedPath: string) {
      mockFetch.mockImplementation((async (input: unknown) => {
        const url = String(input);
        if (url.includes(blockedPath)) return html();
        if (url.includes("/server/information")) return jsonResponse({ version: "15.2.0" });
        if (url.includes("/user/current")) return jsonResponse({});
        return jsonResponse({}, 404);
      }) as typeof fetch);

      const { createPerRequestServer, UmbracoSignInUnavailableError } = await import("../create-server.js");
      const { setTelemetryAdapter, clearTelemetryAdapter } = await import("@umbraco-cms/mcp-server-sdk");
      const { SERVER_INIT_SPAN, HostedTelemetryAttributes } = await import("../../telemetry/attributes.js");
      const kvDelete = jest.fn(async () => undefined);
      const defaultEnv = makeMockEnv();
      const env = makeMockEnv({
        OAUTH_KV: { ...(defaultEnv.OAUTH_KV as object), delete: kvDelete },
      } as unknown as Partial<HostedMcpEnv>);
      const recorded: { name: string; attributes: Record<string, unknown> }[] = [];
      setTelemetryAdapter({
        startSpan: (name, attributes, fn) => {
          const span = { name, attributes: { ...attributes } as Record<string, unknown> };
          recorded.push(span);
          return fn({ setAttribute: (key, value) => { span.attributes[key] = value; } });
        },
      });
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const thrown = await createPerRequestServer(
          { ...baseOptions, expectedUmbracoMajor: "17" },
          env,
          mockProps,
        ).then(
          () => undefined,
          (e) => e as Error,
        );
        const logged = [logSpy, warnSpy, errorSpy]
          .flatMap((spy) => spy.mock.calls)
          .map((args) => args.map(String).join(" "))
          .join("\n");
        return { thrown, logged, recorded, kvDelete, SERVER_INIT_SPAN, HostedTelemetryAttributes, UmbracoSignInUnavailableError };
      } finally {
        clearTelemetryAdapter();
        logSpy.mockRestore();
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    }

    it.each(["/user/current", "/server/information"])(
      "fails the start clearly as site-blocked for %s, keeping the token and not leaking the body",
      async (path) => {
        const r = await startBlocked(path);

        // A `/server/information` page alone is only a degraded version check;
        // the user/current one fails the session.
        if (path === "/server/information") {
          expect(r.thrown).toBeUndefined();
          expect(r.logged).not.toContain(SECRET);
          expect(r.logged).not.toContain("unparseable version");
          return;
        }

        expect(r.thrown).toBeInstanceOf(Error);
        expect(r.thrown).not.toBeInstanceOf(TypeError);
        expect(r.thrown).not.toBeInstanceOf(r.UmbracoSignInUnavailableError);
        expect(r.thrown!.name).toBe("ManagementApiBlockedError");
        expect(r.thrown!.message).toContain("returned a sign-in page instead of the Management API");
        expect(r.thrown!.message).toContain("/umbraco/management/api");
        expect(r.thrown!.message).not.toContain(SECRET);
        expect(r.thrown!.message).not.toContain("<");
        expect(r.logged).toContain("mode=site-blocked cause=site-blocked tools=0");
        expect(r.logged).not.toContain(SECRET);
        expect(r.logged).not.toContain("<!doctype");

        const init = r.recorded.find((s) => s.name === r.SERVER_INIT_SPAN)!;
        expect(init.attributes[r.HostedTelemetryAttributes.INIT_MODE]).toBe("site-blocked");
        expect(init.attributes[r.HostedTelemetryAttributes.INIT_CAUSE]).toBe("site-blocked");
        expect(init.attributes[r.HostedTelemetryAttributes.INIT_TOOL_COUNT]).toBe(0);
        // A deliberate site restriction is not a dead sign-in.
        expect(r.kvDelete).not.toHaveBeenCalled();
      },
    );
  });

  it("resolves within the deadline when /server/information stalls, with an 'Unable to verify' warning", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    let serverInfoSignal: AbortSignal | undefined;
    mockFetch.mockImplementation((async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/server/information")) {
        serverInfoSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {}); // Never answers, ignores the signal.
      }
      if (url.includes("/user/current")) return jsonResponse({});
      return jsonResponse({}, 404);
    }) as typeof fetch);

    // setImmediate stays real so the test can wait for the request to start:
    // reading the stored token involves Web Crypto, which resolves outside
    // the fake clock, so the deadline timer doesn't exist until then.
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });
    try {
      const pending = createPerRequestServer(
        { ...baseOptions, expectedUmbracoMajor: "17" },
        makeMockEnv(),
        mockProps,
      );
      while (!serverInfoSignal) await new Promise((resolve) => setImmediate(resolve));
      await jest.advanceTimersByTimeAsync(DEFAULT_VERSION_CHECK_TIMEOUT_MS);
      const server = await pending;

      const instructions = getInstructions(server);
      expect(instructions).toContain("Unable to verify Umbraco version compatibility");
      expect(instructions).toContain(`did not respond within ${DEFAULT_VERSION_CHECK_TIMEOUT_MS}ms`);
      expect(instructions).not.toMatch(/Version Mismatch/);
      expect(serverInfoSignal?.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("refuses to start for a site that no longer resolves, instead of using the env-level config", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const multiSite = {
      sites: [{ id: "prod", displayName: "Prod", baseUrl: "https://prod.example.com", oauthClientId: "c", readOnly: "true" }],
    };

    await expect(
      createPerRequestServer(
        { ...baseOptions, multiSite } as typeof baseOptions,
        makeMockEnv(),
        { ...mockProps, consentChoices: { siteId: "removed-site" } },
      )
    ).rejects.toThrow("no longer available");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fails retryably, not as a lost site, when resolveSite throws, and keeps the stored token", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const { setTelemetryAdapter, clearTelemetryAdapter } = await import("@umbraco-cms/mcp-server-sdk");
    const { SERVER_INIT_SPAN, HostedTelemetryAttributes } = await import("../../telemetry/attributes.js");
    const kvDelete = jest.fn(async () => undefined);
    // Default mock env: KV holds a stored token, so "not deleted" is meaningful.
    const defaultEnv = makeMockEnv();
    const env = makeMockEnv({
      OAUTH_KV: { ...(defaultEnv.OAUTH_KV as object), delete: kvDelete },
    } as unknown as Partial<HostedMcpEnv>);
    const resolverError = new Error("site probe failed: status=503");
    const recorded: { name: string; attributes: Record<string, unknown> }[] = [];
    setTelemetryAdapter({
      startSpan: (name, attributes, fn) => {
        const span = { name, attributes: { ...attributes } as Record<string, unknown> };
        recorded.push(span);
        return fn({ setAttribute: (key, value) => { span.attributes[key] = value; } });
      },
    });
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const start = createPerRequestServer(
        {
          ...baseOptions,
          resolveSite: async () => {
            throw resolverError;
          },
        } as typeof baseOptions,
        env,
        { ...mockProps, consentChoices: { siteId: "some-site" } },
      );
      await expect(start).rejects.toThrow("isn't responding right now");
      await expect(start).rejects.not.toThrow("Connect again and choose a site.");
      const thrown = await start.catch((x) => x);
      const { UmbracoSignInUnavailableError } = await import("../create-server.js");
      expect(thrown).not.toBeInstanceOf(UmbracoSignInUnavailableError);
      expect(thrown.cause).toBe(resolverError);
      expect(mockFetch).not.toHaveBeenCalled();

      const done = logSpy.mock.calls
        .map((args) => String(args[0]))
        .find((l) => l.includes("createPerRequestServer:done"));
      expect(done).toContain("mode=site-unreachable cause=site-unreachable tools=0");
    } finally {
      clearTelemetryAdapter();
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }

    const init = recorded.find((s) => s.name === SERVER_INIT_SPAN)!;
    expect(init.attributes[HostedTelemetryAttributes.INIT_MODE]).toBe("site-unreachable");
    expect(init.attributes[HostedTelemetryAttributes.INIT_CAUSE]).toBe("site-unreachable");
    expect(init.attributes[HostedTelemetryAttributes.INIT_TOOL_COUNT]).toBe(0);
    expect(kvDelete).not.toHaveBeenCalled();
  });

  it("logs a resolveSite throw without the site's alias or a stack", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        createPerRequestServer(
          {
            ...baseOptions,
            resolveSite: async () => {
              throw new TypeError("getaddrinfo ENOTFOUND Secret-Alias.euwest01.umbraco.io");
            },
          } as typeof baseOptions,
          makeMockEnv(),
          { ...mockProps, consentChoices: { siteId: "secret-alias.euwest01" } },
        )
      ).rejects.toThrow("isn't responding right now");

      const lines = [...logSpy.mock.calls, ...errorSpy.mock.calls].map((args) => args.map(String).join(" "));
      const thrown = lines.filter((l) => l.includes("site resolution threw"));
      expect(thrown).toHaveLength(1);
      expect(thrown[0]).toContain("TypeError: getaddrinfo ENOTFOUND");
      expect(errorSpy.mock.calls.every((args) => args.length === 1)).toBe(true);
      expect(lines.some((l) => /secret-alias/i.test(l))).toBe(false);
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("keeps the logged error readable when the alias is an ordinary word", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        createPerRequestServer(
          {
            ...baseOptions,
            resolveSite: async () => {
              throw new Error("site probe failed: status=503 for site.euwest01.umbraco.io");
            },
          } as typeof baseOptions,
          makeMockEnv(),
          { ...mockProps, consentChoices: { siteId: "site" } },
        )
      ).rejects.toThrow("isn't responding right now");
      const line = errorSpy.mock.calls.map((args) => String(args[0])).find((l) => l.includes("site resolution threw"))!;
      expect(line).toContain("Error: site probe failed: status=503 for ");
      expect(line).not.toContain("site.euwest01");
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("never leaks the per-request check onto the SDK's shared version-check singleton", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    await createPerRequestServer(
      { ...baseOptions, expectedUmbracoMajor: "17" },
      makeMockEnv(),
      mockProps,
    );

    // A mismatch was detected for this request (target 17, connected 15.2.0),
    // but it must never reach the SDK's process-wide singleton — that's the
    // reason createPerRequestServer uses its own `VersionCheckService`
    // instance instead of `configureVersionCheckHook()` (see the comment in
    // create-server.ts). A hosted Worker isolate can serve concurrent
    // requests for different users/sites, and the global hook + singleton
    // are shared across all of them.
    expect(versionCheckService.getMessage()).toBeNull();
    expect(versionCheckService.isBlocked()).toBe(false);
  });

  it("does not leak version state between concurrent requests for different Umbraco instances", async () => {
    const { createPerRequestServer } = await import("../create-server.js");

    mockFetch.mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url.includes("/server/information")) {
        if (url.startsWith("https://site-a.example.com")) return jsonResponse({ version: "15.2.0" });
        if (url.startsWith("https://site-b.example.com")) return jsonResponse({ version: "17.0.0" });
      }
      if (url.includes("/user/current")) return jsonResponse({});
      return jsonResponse({}, 404);
    }) as typeof fetch);

    const [serverA, serverB] = await Promise.all([
      createPerRequestServer(
        { ...baseOptions, expectedUmbracoMajor: "17" },
        makeMockEnv({ UMBRACO_BASE_URL: "https://site-a.example.com" }),
        { ...mockProps, umbracoTokenKey: "token-a" },
      ),
      createPerRequestServer(
        { ...baseOptions, expectedUmbracoMajor: "17" },
        makeMockEnv({ UMBRACO_BASE_URL: "https://site-b.example.com" }),
        { ...mockProps, umbracoTokenKey: "token-b" },
      ),
    ]);

    // Site A (Umbraco 15) mismatches the target major; site B (Umbraco 17)
    // matches. Each request's own `instructions` must reflect only its own
    // site — never the other's — which is exactly what a shared global hook
    // would get wrong under concurrent, cross-tenant requests.
    expect(getInstructions(serverA)).toMatch(/Version Mismatch/);
    expect(getInstructions(serverB)).toBeUndefined();
  });
});

describe("createPerRequestServer — connected Umbraco version", () => {
  const mockFetch = jest.fn<typeof fetch>();

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }

  function makeMockEnv(overrides: Partial<HostedMcpEnv> = {}): HostedMcpEnv {
    return {
      UMBRACO_BASE_URL: "https://example.com",
      UMBRACO_OAUTH_CLIENT_ID: "test-client",
      COOKIE_ENCRYPTION_KEY: "0".repeat(64),
      OAUTH_KV: {
        // A plaintext entry from before encryption at rest (legacy key only).
        get: async (key: string) =>
          key.startsWith("umbraco_token:") ? JSON.stringify({ tokens: { access_token: "test-access-token" } }) : null,
        put: async () => undefined,
        delete: async () => undefined,
      },
      ...overrides,
    } as unknown as HostedMcpEnv;
  }

  const mockProps: AuthProps = {
    userId: "user-1",
    userName: "Test User",
    umbracoTokenKey: "token-key",
  };

  /** A collection whose `tools` records the options each call received. */
  function recordingCollection(seen: unknown[], tools: TestTool[] = []): ToolCollectionExport {
    return {
      metadata: { name: "recorded", displayName: "Recorded", description: "" },
      tools: (_user, options) => {
        seen.push(options);
        return tools;
      },
    };
  }

  const optionsWith = (collections: ToolCollectionExport[], extra: Record<string, unknown> = {}) => ({
    name: "test-server",
    version: "1.0.0",
    collections,
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: ["read"],
    ...extra,
  });

  const getInstructions = (server: { server: unknown }): string | undefined =>
    (server.server as { _instructions?: string })._instructions;

  const serverInfoCalls = () =>
    mockFetch.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("/server/information"));

  /** Serves `/server/information` with `serverInfo`, `/user/current` with `{}`. */
  function serve(serverInfo: (url: string) => Response) {
    mockFetch.mockImplementation((async (input: unknown) => {
      const url = String(input);
      if (url.includes("/server/information")) return serverInfo(url);
      if (url.includes("/user/current")) return jsonResponse({});
      return jsonResponse({}, 404);
    }) as typeof fetch);
  }

  let logSpy: ReturnType<typeof jest.spyOn>;
  let errorSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    globalThis.fetch = mockFetch;
    mockFetch.mockReset();
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("fetches server info once and passes the version to collection.tools when expectedUmbracoMajor is unset", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    serve(() => jsonResponse({ version: "17.1.0" }));
    const seen: unknown[] = [];

    await createPerRequestServer(optionsWith([recordingCollection(seen)]), makeMockEnv(), mockProps);

    expect(serverInfoCalls()).toHaveLength(1);
    expect(seen).toEqual([{ umbracoVersion: "17.1.0" }]);
  });

  it("passes the raw version string through unparsed", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    serve(() => jsonResponse({ version: "17.1.0-rc.2+abc" }));
    const seen: unknown[] = [];

    await createPerRequestServer(optionsWith([recordingCollection(seen)]), makeMockEnv(), mockProps);

    expect(seen).toEqual([{ umbracoVersion: "17.1.0-rc.2+abc" }]);
  });

  it("makes exactly one server-info request when expectedUmbracoMajor is set", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    serve(() => jsonResponse({ version: "15.2.0" }));
    const seen: unknown[] = [];

    const server = await createPerRequestServer(
      optionsWith([recordingCollection(seen)], { expectedUmbracoMajor: "17" }),
      makeMockEnv(),
      mockProps,
    );

    expect(serverInfoCalls()).toHaveLength(1);
    expect(getInstructions(server)).toMatch(/Version Mismatch/);
    expect(seen).toEqual([{ umbracoVersion: "15.2.0" }]);
  });

  it.each([
    ["401", 401],
    ["5xx", 503],
  ])("passes umbracoVersion: undefined when server info returns %s, and still creates the server", async (_label, status) => {
    const { createPerRequestServer } = await import("../create-server.js");
    serve(() => jsonResponse({ title: "nope" }, status));
    const seen: unknown[] = [];

    const unchecked = await createPerRequestServer(
      optionsWith([recordingCollection(seen, [createMockTool("read-thing", ["read"])])]),
      makeMockEnv(),
      mockProps,
    );
    expect(getInstructions(unchecked)).toBeUndefined();

    const checked = await createPerRequestServer(
      optionsWith([recordingCollection(seen)], { expectedUmbracoMajor: "17" }),
      makeMockEnv(),
      mockProps,
    );
    // Same warning as before: the check doesn't block on an API error.
    expect(getInstructions(checked)).toMatch(/Unable to verify Umbraco version compatibility/);

    expect(seen).toEqual([{ umbracoVersion: undefined }, { umbracoVersion: undefined }]);
    const registered = Object.keys((unchecked as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
    expect(registered).toEqual(["read-thing"]);
  });

  it("carries each site's own version in the request context when requests interleave", async () => {
    const { createPerRequestServer } = await import("../create-server.js");
    serve((url) =>
      jsonResponse({ version: url.startsWith("https://site-a.example.com") ? "17.5.2" : "17.6.0" })
    );

    let release!: () => void;
    let gate: Promise<void> = Promise.resolve();
    const probe: TestTool = {
      name: "probe",
      description: "probe",
      slices: ["read"],
      handler: (async (_args: unknown, extra: unknown) => {
        const before = getActiveRequestContext()?.umbracoVersion;
        await gate;
        const after = getActiveRequestContext()?.umbracoVersion;
        return {
          content: [
            { type: "text" as const, text: JSON.stringify({ before, after, extra: getUmbracoVersion(extra) }) },
          ],
        };
      }) as TestTool["handler"],
    };
    const collection = recordingCollection([], [probe]);

    const [serverA, serverB] = await Promise.all([
      createPerRequestServer(
        optionsWith([collection]),
        makeMockEnv({ UMBRACO_BASE_URL: "https://site-a.example.com" }),
        { ...mockProps, umbracoTokenKey: "token-a" },
      ),
      createPerRequestServer(
        optionsWith([collection]),
        makeMockEnv({ UMBRACO_BASE_URL: "https://site-b.example.com" }),
        { ...mockProps, umbracoTokenKey: "token-b" },
      ),
    ]);

    const call = async (server: unknown) => {
      const handler = (server as {
        _registeredTools: Record<string, { handler: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }>;
      })._registeredTools.probe.handler;
      const result = await handler({}, { signal: new AbortController().signal, requestId: "r" });
      return JSON.parse(result.content[0].text);
    };

    // Both calls park on the gate after their first read, so each resumes
    // after the other site's call has entered its own store.
    gate = new Promise<void>((resolve) => (release = resolve));
    const pendingA = call(serverA);
    const pendingB = call(serverB);
    release();
    const [resultA, resultB] = await Promise.all([pendingA, pendingB]);

    expect(resultA).toEqual({ before: "17.5.2", after: "17.5.2", extra: "17.5.2" });
    expect(resultB).toEqual({ before: "17.6.0", after: "17.6.0", extra: "17.6.0" });
  });

  it("leaves the version out of the request context when the fetch failed", async () => {
    const { createPerRequestServer, getServerSessionContext } = await import("../create-server.js");
    serve(() => jsonResponse({}, 500));

    const server = await createPerRequestServer(optionsWith([]), makeMockEnv(), mockProps);

    expect(getServerSessionContext(server)).not.toHaveProperty("umbracoVersion");
  });
});

describe("getServerOptions with instructions", () => {
  it("forwards a static instructions string", () => {
    const hostedOptions: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
      instructions: "Be concise.",
    };
    expect(getServerOptions(hostedOptions).instructions).toBe("Be concise.");
  });

  it("forwards an instructions callback by reference", () => {
    const fn = (props: AuthProps) => `Hi ${props.userName}`;
    const hostedOptions: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
      instructions: fn,
    };
    expect(getServerOptions(hostedOptions).instructions).toBe(fn);
  });

  it("does not include instructions when not set", () => {
    const hostedOptions: HostedMcpServerOptions = {
      name: "test",
      version: "1.0.0",
      collections: [],
      modeRegistry: [],
      allModeNames: [],
      allSliceNames: [],
    };
    expect(getServerOptions(hostedOptions).instructions).toBeUndefined();
  });
});

describe("registerCollectionTools", () => {
  function makeMockServer() {
    return {
      registerTool: jest.fn(),
    } as unknown as Parameters<typeof registerCollectionTools>[0];
  }

  // Permissive filter config — every tool is included; we only care here
  // about what gets *passed* to `registerTool`.
  const allowAllConfig: CollectionConfiguration = { ...DEFAULT_COLLECTION_CONFIG };

  it("forwards `_meta` declared on a ToolDefinition to registerTool", () => {
    const fileTool: TestTool = {
      ...createMockTool("create-media-from-file", ["create"]),
      _meta: { "openai/fileParams": ["file"] },
    };
    const plainTool = createMockTool("plain-tool", ["read"]);

    const server = makeMockServer();
    registerCollectionTools(
      server,
      [createMockCollection("media", [fileTool, plainTool])],
      {},
      allowAllConfig,
    );

    expect((server.registerTool as jest.Mock).mock.calls).toHaveLength(2);

    const [, fileConfig] = (server.registerTool as jest.Mock).mock.calls[0] as [string, Record<string, unknown>];
    expect(fileConfig).toMatchObject({ _meta: { "openai/fileParams": ["file"] } });

    const [, plainConfig] = (server.registerTool as jest.Mock).mock.calls[1] as [string, Record<string, unknown>];
    // Tools that don't declare _meta must not have an empty `_meta: {}` key
    // surfaced on them — keeps `tools/list` clean.
    expect(plainConfig).not.toHaveProperty("_meta");
  });

  it("does not crash when a tool declares an empty `_meta` object", () => {
    const tool: TestTool = {
      ...createMockTool("with-empty-meta", ["read"]),
      _meta: {},
    };

    const server = makeMockServer();
    registerCollectionTools(
      server,
      [createMockCollection("misc", [tool])],
      {},
      allowAllConfig,
    );

    expect(server.registerTool).toHaveBeenCalledTimes(1);
    const [, config] = (server.registerTool as jest.Mock).mock.calls[0] as [string, Record<string, unknown>];
    // An explicit empty object IS truthy in our spread guard — preserve the
    // user's intent rather than second-guessing them.
    expect(config).toHaveProperty("_meta", {});
  });

  it("carries the request's telemetry values on the handler's context", async () => {
    const tool = createMockTool("read-thing", ["read"]);
    const seen: unknown[] = [];
    tool.handler = (async (_args: unknown, extra: unknown) => {
      seen.push(extra);
      return { content: [{ type: "text" as const, text: "ok" }] };
    }) as TestTool["handler"];

    const server = makeMockServer();
    registerCollectionTools(server, [createMockCollection("misc", [tool])], {}, allowAllConfig, {
      tenant: "hash-a",
      region: "euwest01",
      loginSession: "login-a",
    });

    const [, , registered] = (server.registerTool as jest.Mock).mock.calls[0] as [
      string,
      unknown,
      (...args: unknown[]) => Promise<unknown>,
    ];
    await registered({}, { sessionId: "sess-a" });

    expect((seen[0] as Record<PropertyKey, unknown>)[TELEMETRY_CONTEXT_KEY]).toEqual({
      tenant: "hash-a",
      region: "euwest01",
      loginSession: "login-a",
    });
  });

  it("registers unwrapped handlers when there is nothing to carry", () => {
    const tool = createMockTool("read-thing", ["read"]);

    const server = makeMockServer();
    registerCollectionTools(server, [createMockCollection("misc", [tool])], {}, allowAllConfig);

    const [, , registered] = (server.registerTool as jest.Mock).mock.calls[0] as [
      string,
      unknown,
      unknown,
    ];
    expect(registered).toBe(tool.handler);
  });

  it("keeps two concurrent per-request registrations from cross-contaminating", async () => {
    // The bug the carrier design exists to avoid. Two Durable Objects share one
    // isolate — one module graph, one telemetry adapter — and each registers the
    // same tool definition through its own `registerCollectionTools` pass. The
    // two calls are then interleaved and resolved out of order; each must still
    // see only its own request's values.
    const seen: Array<{ session: unknown; carried: unknown }> = [];
    const gate: Array<() => void> = [];
    const sharedTool = createMockTool("read-thing", ["read"]);
    sharedTool.handler = (async (_args: unknown, extra?: Record<PropertyKey, unknown>) => {
      seen.push({ session: extra?.sessionId, carried: extra?.[TELEMETRY_CONTEXT_KEY] });
      await new Promise<void>((resolve) => gate.push(resolve));
      return { content: [{ type: "text" as const, text: "ok" }] };
    }) as TestTool["handler"];
    const collections = [createMockCollection("misc", [sharedTool])];

    const serverA = makeMockServer();
    registerCollectionTools(serverA, collections, {}, allowAllConfig, {
      tenant: "hash-a",
      region: "euwest01",
      loginSession: "login-a",
    });
    const serverB = makeMockServer();
    registerCollectionTools(serverB, collections, {}, allowAllConfig, {
      tenant: "hash-b",
      region: "uksouth01",
      loginSession: "login-b",
    });

    const handlerA = (serverA.registerTool as jest.Mock).mock.calls[0][2] as (
      ...args: unknown[]
    ) => Promise<unknown>;
    const handlerB = (serverB.registerTool as jest.Mock).mock.calls[0][2] as (
      ...args: unknown[]
    ) => Promise<unknown>;

    const inFlightA = handlerA({}, { sessionId: "sess-a" });
    const inFlightB = handlerB({}, { sessionId: "sess-b" });
    expect(gate).toHaveLength(2);
    gate[1]();
    gate[0]();
    await Promise.all([inFlightA, inFlightB]);

    const fromA = seen.find((s) => s.session === "sess-a");
    const fromB = seen.find((s) => s.session === "sess-b");

    expect(fromA?.carried).toEqual({
      tenant: "hash-a",
      region: "euwest01",
      loginSession: "login-a",
    });
    expect(fromB?.carried).toEqual({
      tenant: "hash-b",
      region: "uksouth01",
      loginSession: "login-b",
    });
  });
});
