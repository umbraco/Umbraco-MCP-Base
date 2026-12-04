/**
 * OAuth provider version marker (Workers behind a router).
 *
 * The router records its `@cloudflare/workers-oauth-provider` version in its
 * shared login store; each Worker warns, on router requests, when its own
 * bundled version can't share that store's login records.
 */

import { describe, expect, it, jest, beforeEach, afterEach } from "@jest/globals";
import type { HostedMcpEnv } from "../../types/env.js";
import {
  areOAuthProviderVersionsCompatible,
  BUNDLED_OAUTH_PROVIDER_VERSION,
  OAUTH_PROVIDER_MARKER_KEY,
  warnOnOAuthProviderMismatch,
  writeOAuthProviderMarker,
} from "../oauth-provider-version.js";
import { createWorkerExport, type HostedMcpServerOptions } from "../../server/worker-entry.js";

function makeKv(entries: Record<string, string> = {}) {
  const data = new Map(Object.entries(entries));
  return {
    get: jest.fn(async (key: string) => data.get(key) ?? null),
    put: jest.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
    delete: jest.fn(async () => undefined),
  };
}
type Kv = ReturnType<typeof makeKv>;
const asKv = (kv: Kv) => kv as unknown as KVNamespace;

const marker = (version: string, writtenBy = "cms-router") =>
  JSON.stringify({ version, writtenBy, writtenAt: "2026-12-04T12:00:00.000Z" });

const T0 = 1_000_000;
const FIVE_MINUTES = 5 * 60 * 1000;

let logSpy: ReturnType<typeof jest.spyOn>;
let warnSpy: ReturnType<typeof jest.spyOn>;
let errorSpy: ReturnType<typeof jest.spyOn>;
beforeEach(() => {
  logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  warnSpy.mockRestore();
  errorSpy.mockRestore();
});

const warnings = () => warnSpy.mock.calls.map((args: unknown[]) => String(args[0]));

describe("BUNDLED_OAUTH_PROVIDER_VERSION", () => {
  it("is the version of the provider package this code resolves", async () => {
    const pkg = await import("@cloudflare/workers-oauth-provider/package.json", { with: { type: "json" } });
    expect(BUNDLED_OAUTH_PROVIDER_VERSION).toBe(pkg.default.version);
    expect(BUNDLED_OAUTH_PROVIDER_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe("areOAuthProviderVersionsCompatible", () => {
  it.each([
    ["0.8.2", "0.8.3", true],
    ["0.8.3", "0.8.3", true],
    ["0.8.3-beta.1", "0.8.0", true],
    ["0.8.3", "0.9.0", false],
    ["0.8.3", "1.8.3", false],
    ["1.2.0", "1.5.1", true],
    ["1.2.0", "2.0.0", false],
    ["0.8.3", "latest", false],
    ["", "0.8.3", false],
  ])("%s and %s → %s", (a, b, expected) => {
    expect(areOAuthProviderVersionsCompatible(a, b)).toBe(expected);
    expect(areOAuthProviderVersionsCompatible(b, a)).toBe(expected);
  });
});

describe("writeOAuthProviderMarker", () => {
  it("stores the version, writer and time under the marker key", async () => {
    const kv = makeKv();

    await writeOAuthProviderMarker(asKv(kv), "cms-router", "0.8.3", new Date("2026-12-04T12:00:00.000Z"));

    expect(kv.put).toHaveBeenCalledWith(OAUTH_PROVIDER_MARKER_KEY, marker("0.8.3"));
  });

  it("defaults to the bundled version", async () => {
    const kv = makeKv();
    await writeOAuthProviderMarker(asKv(kv), "cms-router");
    const stored = JSON.parse(String(kv.put.mock.calls[0][1])) as { version: string };
    expect(stored.version).toBe(BUNDLED_OAUTH_PROVIDER_VERSION);
  });
});

describe("warnOnOAuthProviderMismatch", () => {
  it("stays quiet when the versions are compatible", async () => {
    const kv = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: marker("0.8.2") });

    await warnOnOAuthProviderMismatch(asKv(kv), "forms-mcp-18", "0.8.3", T0);

    expect(kv.get).toHaveBeenCalledWith(OAUTH_PROVIDER_MARKER_KEY);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("warns on every request while incompatible, naming the Worker and both versions", async () => {
    const kv = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: marker("0.9.0") });

    await warnOnOAuthProviderMismatch(asKv(kv), "forms-mcp-18", "0.8.3", T0);
    await warnOnOAuthProviderMismatch(asKv(kv), "forms-mcp-18", "0.8.3", T0 + 1000);

    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toContain("OAuth provider version mismatch");
    expect(warnings()[0]).toContain("worker=forms-mcp-18");
    expect(warnings()[0]).toContain("worker_version=0.8.3");
    expect(warnings()[0]).toContain("router_version=0.9.0");
    expect(warnings()[0]).toContain("marker_written_by=cms-router");
  });

  it("reads the marker once per five minutes per store", async () => {
    const kv = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: marker("0.8.3") });

    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0);
    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0 + FIVE_MINUTES - 1);
    expect(kv.get).toHaveBeenCalledTimes(1);

    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0 + FIVE_MINUTES);
    expect(kv.get).toHaveBeenCalledTimes(2);
  });

  it("picks up a changed marker after the cache expires", async () => {
    const kv = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: marker("0.8.3") });
    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0);

    await kv.put(OAUTH_PROVIDER_MARKER_KEY, marker("0.9.0"));
    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0 + 1000);
    expect(warnSpy).not.toHaveBeenCalled();

    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0 + FIVE_MINUTES);
    expect(warnings()[0]).toContain("router_version=0.9.0");
  });

  it("logs a missing marker as information once per read, not as a warning", async () => {
    const kv = makeKv();

    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0);
    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0 + 1000);

    expect(warnSpy).not.toHaveBeenCalled();
    const info = logSpy.mock.calls.map((args: unknown[]) => String(args[0])).filter((l: string) => l.includes("no OAuth provider marker"));
    expect(info).toHaveLength(1);
  });

  it.each([["not json"], [JSON.stringify({ writtenBy: "cms-router" })], [JSON.stringify("0.8.3")]])(
    "warns when the marker is unreadable (%s)",
    async (raw) => {
      const kv = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: raw });
      await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0);
      expect(warnings()[0]).toContain("marker in the router's login store is unreadable");
    }
  );

  it("keeps values from the store to safe characters on the log line", async () => {
    const kv = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: marker("9.0.0\nforged=line", "router <x>") });

    await warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0);

    expect(warnings()[0]).not.toContain("\n");
    expect(warnings()[0]).toContain("router_version=9.0.0?forged?line");
    expect(warnings()[0]).toContain("marker_written_by=router??x?");
  });

  it("never throws when the KV read fails", async () => {
    const kv = makeKv();
    kv.get.mockRejectedValueOnce(new Error("KV down"));

    await expect(warnOnOAuthProviderMismatch(asKv(kv), "w", "0.8.3", T0)).resolves.toBeUndefined();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("version check failed");
  });
});

describe("createWorkerExport — checks the marker on router requests only", () => {
  const options: HostedMcpServerOptions = {
    name: "forms-mcp-18",
    version: "0.0.0",
    collections: [],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
  };
  const provider = { fetch: jest.fn(async () => new Response("ok")) };

  function makeEnv() {
    const own = makeKv();
    const router = makeKv({ [OAUTH_PROVIDER_MARKER_KEY]: marker("0.0.1") });
    const env = {
      UMBRACO_BASE_URL: "https://site.example.com",
      UMBRACO_OAUTH_CLIENT_ID: "test",
      OAUTH_KV: asKv(own),
      OAUTH_KV_SHARED: asKv(router),
      ROUTER_HOSTS: "cms.editor.mcp.example.com",
      MCP_AGENT: {} as DurableObjectNamespace,
    } as HostedMcpEnv;
    return { env, own, router };
  }

  it("warns on a router-host request when the router's marker is incompatible", async () => {
    const { env, own, router } = makeEnv();

    const response = await createWorkerExport(provider, options).fetch(
      new Request("https://cms.editor.mcp.example.com/token", { method: "POST" }),
      env,
      {} as ExecutionContext
    );

    expect(response.status).toBe(200);
    expect(router.get).toHaveBeenCalledWith(OAUTH_PROVIDER_MARKER_KEY);
    expect(own.get).not.toHaveBeenCalledWith(OAUTH_PROVIDER_MARKER_KEY);
    expect(warnings()[0]).toContain("worker=forms-mcp-18");
    expect(warnings()[0]).toContain("router_version=0.0.1");
  });

  it("doesn't look for a marker on the Worker's own host", async () => {
    const { env, own, router } = makeEnv();

    await createWorkerExport(provider, options).fetch(
      new Request("https://forms-mcp-18.example.workers.dev/token", { method: "POST" }),
      env,
      {} as ExecutionContext
    );

    expect(router.get).not.toHaveBeenCalled();
    expect(own.get).not.toHaveBeenCalledWith(OAUTH_PROVIDER_MARKER_KEY);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
