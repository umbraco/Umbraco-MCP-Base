/**
 * Login store selection by request host (Workers behind a router).
 *
 * Requests on a `ROUTER_HOSTS` host must use `OAUTH_KV_SHARED` end to end:
 * in the Worker (`createWorkerExport`), and in the MCP session, which learns
 * the choice from `props.viaRouter` (`createSiteRoutingApiHandler`). Every
 * other request keeps the Worker's own `OAUTH_KV`.
 */

import { describe, expect, it, jest, beforeEach, afterEach } from "@jest/globals";
import type { HostedMcpEnv } from "../../types/env.js";
import type { AuthProps } from "../../types/auth.js";
import {
  isRouterHost,
  isRouterSession,
  loginStoreEnvForRequest,
  loginStoreEnvForSession,
  RouterLoginStoreUnboundError,
  withRouterLoginStore,
} from "../login-store.js";
import { createWorkerExport, type HostedMcpServerOptions } from "../../server/worker-entry.js";
import { createSiteRoutingApiHandler, type FetchHandler } from "../../site-routing/site-router.js";
import { createPerRequestServer, UmbracoSignInUnavailableError } from "../../server/create-server.js";

const ROUTER_HOST = "cms.editor.mcp.example.com";
const WORKER_HOST = "cms-editor-17.example.workers.dev";

type Kv = KVNamespace & { label: string; get: jest.Mock };

function makeKv(label: string): Kv {
  return {
    label,
    get: jest.fn(async () => null),
    put: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  } as unknown as Kv;
}

function makeEnv(overrides: Partial<HostedMcpEnv> = {}) {
  const ownStore = makeKv("own");
  const routerStore = makeKv("router");
  const env = {
    UMBRACO_BASE_URL: "https://site.example.com",
    UMBRACO_OAUTH_CLIENT_ID: "test",
    OAUTH_KV: ownStore,
    OAUTH_KV_SHARED: routerStore,
    ROUTER_HOSTS: ROUTER_HOST,
    MCP_AGENT: {} as DurableObjectNamespace,
    ...overrides,
  } as HostedMcpEnv;
  return { env, ownStore, routerStore };
}

const request = (host: string, path = "/token") => new Request(`https://${host}${path}`, { method: "POST" });

describe("isRouterHost", () => {
  it("is false when ROUTER_HOSTS is unset or empty", () => {
    expect(isRouterHost(request(ROUTER_HOST), makeEnv({ ROUTER_HOSTS: undefined }).env)).toBe(false);
    expect(isRouterHost(request(ROUTER_HOST), makeEnv({ ROUTER_HOSTS: " , " }).env)).toBe(false);
  });

  it("matches a listed host, ignoring case and spaces around entries", () => {
    const { env } = makeEnv({ ROUTER_HOSTS: ` other.example.com , CMS.Editor.MCP.example.com ` });
    expect(isRouterHost(request(ROUTER_HOST), env)).toBe(true);
    expect(isRouterHost(request("CMS.EDITOR.MCP.EXAMPLE.COM"), env)).toBe(true);
  });

  it("does not match the Worker's own host or a host that only contains a router host", () => {
    const { env } = makeEnv();
    expect(isRouterHost(request(WORKER_HOST), env)).toBe(false);
    expect(isRouterHost(request(`evil-${ROUTER_HOST}`), env)).toBe(false);
    expect(isRouterHost(request(`${ROUTER_HOST}.evil.example`), env)).toBe(false);
  });

  it("compares the port too", () => {
    const { env } = makeEnv({ ROUTER_HOSTS: "localhost:8790" });
    expect(isRouterHost(request("localhost:8790"), env)).toBe(true);
    expect(isRouterHost(request("localhost:8787"), env)).toBe(false);
  });
});

describe("withRouterLoginStore", () => {
  it("swaps OAUTH_KV for the router's store and drops the cached OAuth helpers", () => {
    const { env, ownStore, routerStore } = makeEnv({
      OAUTH_PROVIDER: { boundTo: "own" } as unknown as HostedMcpEnv["OAUTH_PROVIDER"],
    });

    const swapped = withRouterLoginStore(env);

    expect(swapped.OAUTH_KV).toBe(routerStore);
    expect("OAUTH_PROVIDER" in swapped).toBe(false);
    expect(swapped.UMBRACO_BASE_URL).toBe(env.UMBRACO_BASE_URL);
    // The Worker's own env is untouched.
    expect(env.OAUTH_KV).toBe(ownStore);
    expect(env.OAUTH_PROVIDER).toEqual({ boundTo: "own" });
  });

  it("throws rather than fall back to the Worker's own store when OAUTH_KV_SHARED isn't bound", () => {
    const { env } = makeEnv({ OAUTH_KV_SHARED: undefined });
    expect(() => withRouterLoginStore(env)).toThrow(RouterLoginStoreUnboundError);
  });
});

describe("loginStoreEnvForRequest / loginStoreEnvForSession", () => {
  it("returns the same env object for direct requests and unmarked sessions", () => {
    const { env } = makeEnv();
    expect(loginStoreEnvForRequest(request(WORKER_HOST), env)).toBe(env);
    expect(loginStoreEnvForSession(env, undefined)).toBe(env);
    expect(loginStoreEnvForSession(env, { viaRouter: false })).toBe(env);
  });

  it("uses the router's store for router-host requests and sessions marked viaRouter", () => {
    const { env, routerStore } = makeEnv();
    expect(loginStoreEnvForRequest(request(ROUTER_HOST), env).OAUTH_KV).toBe(routerStore);
    expect(loginStoreEnvForSession(env, { viaRouter: true }).OAUTH_KV).toBe(routerStore);
  });

  it("only accepts viaRouter === true", () => {
    const { env } = makeEnv();
    expect(loginStoreEnvForSession(env, { viaRouter: "true" } as unknown as Partial<AuthProps>)).toBe(env);
  });

  it("isRouterSession reads the same mark", () => {
    expect(isRouterSession({ viaRouter: true })).toBe(true);
    expect(isRouterSession({ viaRouter: false })).toBe(false);
    expect(isRouterSession(undefined)).toBe(false);
    expect(isRouterSession({ viaRouter: "true" } as unknown as Partial<AuthProps>)).toBe(false);
  });
});

describe("createWorkerExport — login store by host", () => {
  const options: HostedMcpServerOptions = {
    name: "test-mcp",
    version: "0.0.0",
    collections: [],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
  };

  let errorSpy: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  /**
   * A stand-in for OAuthProvider that caches its helpers on the env it is
   * given, bound to that env's OAUTH_KV, exactly as
   * `@cloudflare/workers-oauth-provider` does.
   */
  function makeCachingProvider() {
    const seen: Array<{ kv: unknown; helpersKv: unknown }> = [];
    const fetch = jest.fn(async (_request: Request, env: HostedMcpEnv) => {
      if (!env.OAUTH_PROVIDER) {
        env.OAUTH_PROVIDER = { kv: env.OAUTH_KV } as unknown as HostedMcpEnv["OAUTH_PROVIDER"];
      }
      seen.push({ kv: env.OAUTH_KV, helpersKv: (env.OAUTH_PROVIDER as unknown as { kv: unknown }).kv });
      return new Response("ok");
    });
    return { provider: { fetch }, seen };
  }

  it("keeps the Worker's own store for its direct host", async () => {
    const { env, ownStore } = makeEnv();
    const { provider, seen } = makeCachingProvider();

    const response = await createWorkerExport(provider, options).fetch(request(WORKER_HOST), env, {} as ExecutionContext);

    expect(response.status).toBe(200);
    expect(provider.fetch.mock.calls[0][1]).toBe(env);
    expect(seen[0]).toEqual({ kv: ownStore, helpersKv: ownStore });
  });

  it("gives OAuthProvider the router's store, and helpers bound to it, on a router host", async () => {
    const { env, ownStore, routerStore } = makeEnv();
    const { provider, seen } = makeCachingProvider();
    const worker = createWorkerExport(provider, options);

    // A direct request first caches helpers bound to the Worker's own store on
    // the Worker's env (the mix-up the security review found in the spike).
    await worker.fetch(request(WORKER_HOST), env, {} as ExecutionContext);
    await worker.fetch(request(ROUTER_HOST), env, {} as ExecutionContext);
    // And a direct request afterwards still gets its own store.
    await worker.fetch(request(WORKER_HOST), env, {} as ExecutionContext);

    expect(seen).toEqual([
      { kv: ownStore, helpersKv: ownStore },
      { kv: routerStore, helpersKv: routerStore },
      { kv: ownStore, helpersKv: ownStore },
    ]);
    expect(env.OAUTH_KV).toBe(ownStore);
  });

  it("answers 500 without reaching OAuthProvider on a router host when OAUTH_KV_SHARED isn't bound", async () => {
    const { env } = makeEnv({ OAUTH_KV_SHARED: undefined });
    const { provider } = makeCachingProvider();

    const response = await createWorkerExport(provider, options).fetch(request(ROUTER_HOST), env, {} as ExecutionContext);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "server_error", error_description: "Login store not configured" });
    expect(provider.fetch).not.toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("OAUTH_KV_SHARED");
  });
});

describe("createSiteRoutingApiHandler — marks router requests for the session", () => {
  // No umbracoTokenKey in these props, so the handler's sign-in and session
  // checks have nothing to check and pass the request straight through.
  async function propsSeenBySession(host: string, props: Record<string, unknown>) {
    const { env } = makeEnv();
    const base = { fetch: jest.fn<FetchHandler>(async () => new Response("from-agent")) };
    const ctx = { props: { userId: "user-1", ...props } } as unknown as ExecutionContext;

    const response = await createSiteRoutingApiHandler(base).fetch(request(host, "/at/abc/mcp"), env, ctx);

    expect(response.status).toBe(200);
    return (base.fetch.mock.calls[0][2] as unknown as { props: Record<string, unknown> }).props;
  }

  it("sets viaRouter on a router host", async () => {
    const props = await propsSeenBySession(ROUTER_HOST, {});
    expect(props).toEqual({ userId: "user-1", viaRouter: true });
  });

  it("sets viaRouter false on the Worker's own host, overriding any value already in the props", async () => {
    const props = await propsSeenBySession(WORKER_HOST, { viaRouter: true });
    expect(props.viaRouter).toBe(false);
  });
});

describe("createPerRequestServer — session login store", () => {
  const options = {
    name: "test-server",
    version: "1.0.0",
    collections: [],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
  };
  const props = (viaRouter: boolean): AuthProps => ({ userId: "user-1", umbracoTokenKey: "token-key", viaRouter });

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

  // Both stores are empty, so the start fails; what matters is which store
  // the session looked in for the Umbraco sign-in.
  it("looks up the Umbraco sign-in in the router's store for a session marked viaRouter", async () => {
    const { env, ownStore, routerStore } = makeEnv();

    await expect(createPerRequestServer(options, env, props(true))).rejects.toBeInstanceOf(UmbracoSignInUnavailableError);

    expect(routerStore.get).toHaveBeenCalledWith("umbraco_token:token-key");
    expect(ownStore.get).not.toHaveBeenCalled();
  });

  it("looks up the Umbraco sign-in in the Worker's own store otherwise", async () => {
    const { env, ownStore, routerStore } = makeEnv();

    await expect(createPerRequestServer(options, env, props(false))).rejects.toBeInstanceOf(UmbracoSignInUnavailableError);

    expect(ownStore.get).toHaveBeenCalledWith("umbraco_token:token-key");
    expect(routerStore.get).not.toHaveBeenCalled();
  });

  it("fails the start for a router session when OAUTH_KV_SHARED isn't bound", async () => {
    const { env, ownStore } = makeEnv({ OAUTH_KV_SHARED: undefined });

    await expect(createPerRequestServer(options, env, props(true))).rejects.toBeInstanceOf(RouterLoginStoreUnboundError);
    expect(ownStore.get).not.toHaveBeenCalled();
  });
});
