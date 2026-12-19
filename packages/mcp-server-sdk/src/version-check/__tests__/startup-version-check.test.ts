/**
 * Tests for the shared stdio startup guard (umbraco/Umbraco-MCP-Base#428):
 * `resolveExpectedUmbracoMajor`, `runStartupVersionCheck` (deadline, hook,
 * chained-child skip, never throws), `prepareStartupVersionCheck` (deferred
 * block, reported version), `chainedVersionCheckEnv` and
 * `withVersionCheckDeadline`.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from "@jest/globals";
import { z } from "zod";
import { VersionCheckService, type VersionCheckClient } from "../check-umbraco-version.js";
import {
  resolveExpectedUmbracoMajor,
  runStartupVersionCheck,
  prepareStartupVersionCheck,
  withVersionCheckDeadline,
  PARENT_CHECKED_MAJOR_ENV,
  chainedVersionCheckEnv,
  DEFAULT_VERSION_CHECK_TIMEOUT_MS,
} from "../startup-version-check.js";
import { configurePreExecutionHook, withStandardDecorators } from "../../helpers/tool-decorators.js";
import type { AnyToolDefinition } from "../../types/tool-definition.js";
import { callTool as callHandler, testTool } from "../../helpers/__tests__/tool-harness.js";

type ServerInfo = { version: string };

function clientReturning(version: string) {
  const getServerInformation = jest
    .fn<(options?: { signal?: AbortSignal }) => Promise<ServerInfo>>()
    .mockResolvedValue({ version });
  return { client: { getServerInformation } satisfies VersionCheckClient, getServerInformation };
}

function decoratedTool() {
  const handler = jest
    .fn<() => Promise<{ content: { type: "text"; text: string }[] }>>()
    .mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
  const tool = testTool({
    name: "test-tool",
    description: "test tool",
    inputSchema: { name: z.string().optional() },
    slices: [],
    handler,
  });
  return { decorated: withStandardDecorators(tool), handler };
}

const callTool = (decorated: AnyToolDefinition) => callHandler(decorated, {}, {});

/** The options type, for casting deliberately invalid values to it. */
type StartupOptions = Parameters<typeof runStartupVersionCheck>[0];

const savedParentMajor = process.env[PARENT_CHECKED_MAJOR_ENV];
let errorSpy: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
  delete process.env[PARENT_CHECKED_MAJOR_ENV];
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  configurePreExecutionHook(() => undefined);
  if (savedParentMajor === undefined) delete process.env[PARENT_CHECKED_MAJOR_ENV];
  else process.env[PARENT_CHECKED_MAJOR_ENV] = savedParentMajor;
});

describe("resolveExpectedUmbracoMajor", () => {
  it("uses a non-blank override", () => {
    expect(resolveExpectedUmbracoMajor("18", "17")).toBe("18");
  });

  it("trims the override", () => {
    expect(resolveExpectedUmbracoMajor("  18 ", "17")).toBe("18");
  });

  it.each([[""], ["  "], ["\t\n"], [undefined], [null]])("falls back to the generated major for %j", (override) => {
    expect(resolveExpectedUmbracoMajor(override, "17")).toBe("17");
  });

  it("returns undefined when neither is set", () => {
    expect(resolveExpectedUmbracoMajor(" ", undefined)).toBeUndefined();
  });
});

describe("runStartupVersionCheck", () => {
  it("on a mismatch blocks the first decorated call once, then a retry succeeds", async () => {
    const service = new VersionCheckService();
    const { client } = clientReturning("17.3.1");

    const message = await runStartupVersionCheck({
      generatedUmbracoMajor: "18",
      mcpVersion: "1.0.0",
      client,
      service,
    });

    expect(message).toMatch(/Version Mismatch/);
    const { decorated, handler } = decoratedTool();

    const first = await callTool(decorated);
    expect(first.isError).toBe(true);
    expect(JSON.stringify(first)).toMatch(/Version Mismatch/);
    expect(handler).not.toHaveBeenCalled();

    const second = await callTool(decorated);
    expect(second.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("passes a signal to the client", async () => {
    const { client, getServerInformation } = clientReturning("17.0.0");

    await runStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      service: new VersionCheckService(),
    });

    expect(getServerInformation).toHaveBeenCalledTimes(1);
    expect(getServerInformation.mock.calls[0]?.[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("on a match returns null and blocks nothing", async () => {
    const { client } = clientReturning("17.0.0");

    const message = await runStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      service: new VersionCheckService(),
    });

    expect(message).toBeNull();
    const { decorated, handler } = decoratedTool();
    await callTool(decorated);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("with an unreachable CMS returns a warning and blocks nothing", async () => {
    const client: VersionCheckClient = {
      getServerInformation: jest.fn<() => Promise<ServerInfo>>().mockRejectedValue(new Error("fetch failed")),
    };

    const message = await runStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      service: new VersionCheckService(),
    });

    expect(message).toContain("Unable to verify Umbraco version compatibility: fetch failed");
    const { decorated, handler } = decoratedTool();
    await callTool(decorated);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("resolves within the deadline for a client that ignores the signal, and blocks nothing", async () => {
    const client: VersionCheckClient = {
      getServerInformation: () => new Promise<ServerInfo>(() => {}),
    };

    const started = Date.now();
    const message = await runStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      timeoutMs: 50,
      service: new VersionCheckService(),
    });

    expect(Date.now() - started).toBeLessThan(2000);
    expect(message).toContain("Unable to verify Umbraco version compatibility");
    expect(message).toContain("did not respond within 50ms");
    expect(message).toContain("the Umbraco version was not checked and tools are not blocked");
    const { decorated, handler } = decoratedTool();
    await callTool(decorated);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("aborts the signal it gave the client at the deadline", async () => {
    let received: AbortSignal | undefined;
    const client: VersionCheckClient = {
      getServerInformation: ({ signal } = {}) => {
        received = signal;
        return new Promise<ServerInfo>(() => {});
      },
    };

    await runStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      timeoutMs: 20,
      service: new VersionCheckService(),
    });

    expect(received?.aborted).toBe(true);
  });

  it("uses a non-blank override and falls back to the generated major for a blank one", async () => {
    const { client } = clientReturning("17.0.0");

    expect(
      await runStartupVersionCheck({
        expectedUmbracoMajorOverride: "18",
        generatedUmbracoMajor: "17",
        mcpVersion: "1.0.0",
        client,
        service: new VersionCheckService(),
      })
    ).toMatch(/Version Mismatch/);

    expect(
      await runStartupVersionCheck({
        expectedUmbracoMajorOverride: "   ",
        generatedUmbracoMajor: "17",
        mcpVersion: "1.0.0",
        client,
        service: new VersionCheckService(),
      })
    ).toBeNull();
  });

  it.each(["17", "17.4.0", " 17 "])(
    "skips when the parent checked the same major (%j): no request, no block, null",
    async (value) => {
      process.env[PARENT_CHECKED_MAJOR_ENV] = value;
      const { client, getServerInformation } = clientReturning("15.0.0");
      const service = new VersionCheckService();

      const message = await runStartupVersionCheck({
        generatedUmbracoMajor: "17",
        mcpVersion: "1.0.0",
        client,
        service,
      });

      expect(message).toBeNull();
      expect(getServerInformation).not.toHaveBeenCalled();
      expect(service.isBlocked()).toBe(false);
      const { decorated, handler } = decoratedTool();
      await callTool(decorated);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  );

  it("compares the parent's major with the resolved override, not the generated major", async () => {
    process.env[PARENT_CHECKED_MAJOR_ENV] = "17";
    const { client, getServerInformation } = clientReturning("17.0.0");

    const message = await runStartupVersionCheck({
      expectedUmbracoMajorOverride: "18",
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      service: new VersionCheckService(),
    });

    expect(getServerInformation).toHaveBeenCalledTimes(1);
    expect(message).toMatch(/Version Mismatch/);
  });

  it.each(["16", "true", "1", "Latest", ""])(
    "runs the check when the parent checked %j and this server targets 17",
    async (value) => {
      process.env[PARENT_CHECKED_MAJOR_ENV] = value;
      const { client, getServerInformation } = clientReturning("15.0.0");

      const message = await runStartupVersionCheck({
        generatedUmbracoMajor: "17",
        mcpVersion: "1.0.0",
        client,
        service: new VersionCheckService(),
      });

      expect(getServerInformation).toHaveBeenCalledTimes(1);
      expect(message).toMatch(/Version Mismatch/);
    }
  );

  it("never throws", async () => {
    // A client whose method throws synchronously.
    const throwingClient = {
      getServerInformation: () => {
        throw new Error("boom");
      },
    } as unknown as VersionCheckClient;
    await expect(
      runStartupVersionCheck({
        generatedUmbracoMajor: "17",
        mcpVersion: "1.0.0",
        client: throwingClient,
        service: new VersionCheckService(),
      })
    ).resolves.toContain("boom");

    // A broken service, so the failure happens outside checkUmbracoVersion's own try/catch.
    const brokenService = {
      setMessage: () => {
        throw new Error("service exploded");
      },
      setBlocked: () => {
        throw new Error("service exploded");
      },
    } as unknown as VersionCheckService;
    await expect(
      runStartupVersionCheck({
        generatedUmbracoMajor: "17",
        mcpVersion: "1.0.0",
        client: clientReturning("15.0.0").client,
        service: brokenService,
      })
    ).resolves.toBe(
      "⚠️ Umbraco version check could not run, so the Umbraco version was not checked and tools are not blocked: service exploded"
    );

    // Garbage options.
    await expect(runStartupVersionCheck(undefined as unknown as StartupOptions)).resolves.toContain("Umbraco version check could not run");
    await expect(runStartupVersionCheck({ timeoutMs: -1 } as unknown as StartupOptions)).resolves.toBeDefined();
  });

  it("defaults the deadline to 5 seconds", () => {
    expect(DEFAULT_VERSION_CHECK_TIMEOUT_MS).toBe(5000);
  });
});

describe("prepareStartupVersionCheck", () => {
  it("on a mismatch returns the warning but blocks nothing until armBlock", async () => {
    const service = new VersionCheckService();
    const { client } = clientReturning("17.3.1");

    const result = await prepareStartupVersionCheck({
      generatedUmbracoMajor: "18",
      mcpVersion: "1.0.0",
      client,
      service,
    });

    expect(result.message).toMatch(/Version Mismatch/);
    const { decorated, handler } = decoratedTool();

    const beforeArm = await callTool(decorated);
    expect(beforeArm.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(1);

    result.armBlock();
    const first = await callTool(decorated);
    expect(first.isError).toBe(true);
    expect(JSON.stringify(first)).toMatch(/Version Mismatch/);
    expect(handler).toHaveBeenCalledTimes(1);

    const second = await callTool(decorated);
    expect(second.isError).toBeFalsy();
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it.each([["17.3.1", "18"], ["18.1.1+abc", "18"]])(
    "returns the version the instance reported (%j)",
    async (reported, generated) => {
      const result = await prepareStartupVersionCheck({
        generatedUmbracoMajor: generated,
        mcpVersion: "1.0.0",
        client: clientReturning(reported).client,
        service: new VersionCheckService(),
      });

      expect(result.version).toBe(reported);
    }
  );

  it("returns a null version when the lookup fails or times out", async () => {
    const failing = await prepareStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client: { getServerInformation: () => Promise.reject(new Error("fetch failed")) },
      service: new VersionCheckService(),
    });
    expect(failing.version).toBeNull();
    expect(failing.message).toContain("fetch failed");

    const hanging = await prepareStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client: { getServerInformation: () => new Promise<ServerInfo>(() => {}) },
      timeoutMs: 20,
      service: new VersionCheckService(),
    });
    expect(hanging.version).toBeNull();
    expect(hanging.message).toContain("did not respond within 20ms");
  });

  it("skips when the parent checked the same major: no request, null version, armBlock blocks nothing", async () => {
    process.env[PARENT_CHECKED_MAJOR_ENV] = "17";
    const { client, getServerInformation } = clientReturning("15.0.0");

    const result = await prepareStartupVersionCheck({
      generatedUmbracoMajor: "17",
      mcpVersion: "1.0.0",
      client,
      service: new VersionCheckService(),
    });

    expect(result).toMatchObject({ message: null, version: null });
    expect(getServerInformation).not.toHaveBeenCalled();
    result.armBlock();
    const { decorated, handler } = decoratedTool();
    await callTool(decorated);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("never throws, and armBlock is safe after a failure", async () => {
    const result = await prepareStartupVersionCheck(undefined as unknown as StartupOptions);

    expect(result.message).toContain("Umbraco version check could not run");
    expect(result.version).toBeNull();
    expect(() => result.armBlock()).not.toThrow();
  });
});

describe("chainedVersionCheckEnv", () => {
  it("sets the parent-checked major, normalised to the major", () => {
    expect(chainedVersionCheckEnv("17")).toEqual({ [PARENT_CHECKED_MAJOR_ENV]: "17" });
    expect(chainedVersionCheckEnv(" 17.4.0 ")).toEqual({ [PARENT_CHECKED_MAJOR_ENV]: "17" });
  });

  it.each([[undefined], [null], [""], ["Latest"]])("returns {} for %j, so the child runs its own check", (major) => {
    expect(chainedVersionCheckEnv(major)).toEqual({});
  });
});

describe("withVersionCheckDeadline", () => {
  it("resolves with the request's value when it beats the deadline", async () => {
    await expect(withVersionCheckDeadline(async () => "ok", 1000)).resolves.toBe("ok");
  });

  it("rejects at the deadline and aborts the signal", async () => {
    let received: AbortSignal | undefined;
    await expect(
      withVersionCheckDeadline((signal) => {
        received = signal;
        return new Promise(() => {});
      }, 10)
    ).rejects.toThrow("did not respond within 10ms");
    expect(received?.aborted).toBe(true);
  });
});
