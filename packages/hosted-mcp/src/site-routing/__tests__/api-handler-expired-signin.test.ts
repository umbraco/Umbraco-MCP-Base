/**
 * `createSiteRoutingApiHandler` — expired Umbraco sign-in (issue #371).
 *
 * The outer grant issued by OAuthProvider outlives Umbraco's refresh token.
 * Once the inner KV entry is gone, the wrapper must revoke the outer grant and
 * answer `401 invalid_token`, so MCP clients sign in again. Since #451 this
 * is the only way back to sign-in: the Durable Object fails its start
 * (`UmbracoSignInUnavailableError`) rather than serving a one-tool server.
 */

import { describe, expect, it, jest, beforeEach, afterEach } from "@jest/globals";
import type { HostedMcpEnv } from "../../types/env.js";
import type { SiteConfig, SiteRoutingConfig } from "../../types/multi-site.js";
import { createSiteRoutingApiHandler, type FetchHandler } from "../site-router.js";
import { createWorkerExport, type HostedMcpServerOptions } from "../../server/worker-entry.js";

const TOKEN_KEY = "token-key-1";
const BEARER = "user-1:grant-1:secret-1";
const MCP_URL = "https://worker.example.com/at/abc/mcp";

function makeKv(entries: Record<string, string>) {
  return {
    get: jest.fn(async (key: string) => entries[key] ?? null),
    put: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  };
}

function makeEnv(
  kv: ReturnType<typeof makeKv>,
  revokeGrant = jest.fn<(grantId: string, userId: string) => Promise<void>>(async () => undefined)
) {
  const env = {
    UMBRACO_BASE_URL: "https://abc.example.com",
    UMBRACO_OAUTH_CLIENT_ID: "test",
    COOKIE_ENCRYPTION_KEY: "00".repeat(32),
    OAUTH_KV: kv as unknown as KVNamespace,
    MCP_AGENT: {} as DurableObjectNamespace,
    OAUTH_PROVIDER: { revokeGrant } as unknown as HostedMcpEnv["OAUTH_PROVIDER"],
  } as HostedMcpEnv;
  return { env, revokeGrant };
}

const ctxWithProps = (props: unknown = { umbracoTokenKey: TOKEN_KEY }) =>
  ({ props }) as unknown as ExecutionContext;

function mcpRequest(authorization: string | null = `Bearer ${BEARER}`): Request {
  const headers = new Headers();
  if (authorization !== null) headers.set("Authorization", authorization);
  return new Request(MCP_URL, { method: "POST", headers });
}

function makeBase() {
  const fetch = jest.fn<FetchHandler>(async () => new Response("from-agent", { status: 200 }));
  return { fetch };
}

const storedEntry = { [`umbraco_token:${TOKEN_KEY}`]: JSON.stringify({ tokens: { access_token: "a" } }) };

describe("createSiteRoutingApiHandler — expired Umbraco sign-in", () => {
  let errorSpy: ReturnType<typeof jest.spyOn>;
  let warnSpy: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });

  /** The reject-path warning line, if one was logged. */
  const rejectWarning = () =>
    warnSpy.mock.calls.map((args: unknown[]) => String(args[0])).find((l: string) => l.includes("sign-in gone"));

  it("passes through without revoking when the inner entry is present", async () => {
    const base = makeBase();
    const kv = makeKv(storedEntry);
    const { env, revokeGrant } = makeEnv(kv);

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps());

    expect(response.status).toBe(200);
    expect(base.fetch).toHaveBeenCalledTimes(1);
    expect(kv.get).toHaveBeenCalledWith(`umbraco_token:${TOKEN_KEY}`);
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  it("revokes the outer grant once and returns 401 invalid_token when the inner entry is missing", async () => {
    const base = makeBase();
    const { env, revokeGrant } = makeEnv(makeKv({}));

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps());

    expect(response.status).toBe(401);
    expect(base.fetch).not.toHaveBeenCalled();
    expect(revokeGrant).toHaveBeenCalledTimes(1);
    expect(revokeGrant).toHaveBeenCalledWith("grant-1", "user-1");
    const auth = response.headers.get("www-authenticate") ?? "";
    expect(auth).toMatch(/^Bearer /);
    expect(auth).toContain(`error="invalid_token"`);
    expect(auth).toContain(`resource_metadata="`);
    expect(rejectWarning()).toContain("grant_parsed=true");
  });

  it("logs a hashed login reference, never the token key or bearer token", async () => {
    const { env } = makeEnv(makeKv({}));
    const hashedEnv = { ...env, TENANT_HASH_KEY: "tenant-hash-key" } as HostedMcpEnv;

    await createSiteRoutingApiHandler(makeBase()).fetch(mcpRequest(), hashedEnv, ctxWithProps());

    const line = rejectWarning()!;
    expect(line).toMatch(/login=[0-9a-f]{12} /);
    expect(line).not.toContain(TOKEN_KEY);
    expect(line).not.toContain("secret-1");
  });

  it.each([
    ["no Authorization header", null],
    ["a non-Bearer scheme", `Basic ${BEARER}`],
    ["too few segments", "Bearer user-1:grant-1"],
    ["too many segments", "Bearer a:b:c:d"],
    ["empty segments", "Bearer ::"],
  ])("still returns 401 without revoking for a malformed token (%s)", async (_label, authorization) => {
    const { env, revokeGrant } = makeEnv(makeKv({}));

    const response = await createSiteRoutingApiHandler(makeBase()).fetch(
      mcpRequest(authorization),
      env,
      ctxWithProps()
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`error="invalid_token"`);
    expect(revokeGrant).not.toHaveBeenCalled();
    expect(rejectWarning()).toContain("grant_parsed=false");
  });

  it("still returns 401 when revoking the grant throws", async () => {
    const revokeGrant = jest.fn<(grantId: string, userId: string) => Promise<void>>(async () => {
      throw new Error("kv down");
    });
    const { env } = makeEnv(makeKv({}), revokeGrant);

    const response = await createSiteRoutingApiHandler(makeBase()).fetch(mcpRequest(), env, ctxWithProps());

    expect(response.status).toBe(401);
    expect(revokeGrant).toHaveBeenCalledTimes(1);
  });

  it("passes through when there is no token key to check", async () => {
    const base = makeBase();
    const { env, revokeGrant } = makeEnv(makeKv({}));

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps({}));

    expect(response.status).toBe(200);
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  it("passes through (fails open) when the KV read throws", async () => {
    const base = makeBase();
    const kv = makeKv({});
    // Every read throws (the check before forwarding; the stream carries data, so no second one).
    kv.get.mockRejectedValue(new Error("kv unavailable"));
    const { env, revokeGrant } = makeEnv(kv);

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps());

    expect(response.status).toBe(200);
    expect(revokeGrant).not.toHaveBeenCalled();
  });
});

describe("createSiteRoutingApiHandler — 401 resource_metadata matches OAuthProvider's own", () => {
  const siteConfig: SiteConfig = {
    id: "abc",
    displayName: "abc",
    baseUrl: "https://abc.example.com",
    oauthClientId: "test-client",
  };
  const siteRouting: SiteRoutingConfig = {
    pathPrefix: "/at/:siteId",
    resolveSite: async () => siteConfig,
    enabled: () => true,
  };
  const options: HostedMcpServerOptions = {
    name: "test-mcp",
    version: "0.0.0",
    collections: [],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
    siteRouting,
  };

  /**
   * A stand-in for OAuthProvider: it builds `resource_metadata` the way
   * `@cloudflare/workers-oauth-provider` 0.2.4 does (the version the Editor and
   * Dev workers lock): the root URL `${url.origin}/.well-known/oauth-protected-resource`,
   * which `createWorkerExport` rewrites to the tenant URL. It then either 401s
   * itself or hands the request to the apiHandler.
   */
  function makeProvider(apiHandler: { fetch: FetchHandler }, mode: "provider-401" | "api") {
    return {
      fetch: async (request: Request, env: HostedMcpEnv, ctx: ExecutionContext) => {
        if (mode === "api") return apiHandler.fetch(request, env, ctx);
        const url = new URL(request.url);
        const resourceMetadataUrl = `${url.origin}/.well-known/oauth-protected-resource`;
        return new Response(JSON.stringify({ error: "invalid_token" }), {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="OAuth", resource_metadata="${resourceMetadataUrl}", error="invalid_token"`,
          },
        });
      },
    };
  }

  let afterTest: (() => void) | undefined;
  afterEach(() => {
    afterTest?.();
    afterTest = undefined;
  });

  const resourceMetadata = (response: Response) =>
    (response.headers.get("www-authenticate") ?? "").match(/resource_metadata="([^"]*)"/)?.[1];

  it("carries the same resource_metadata for the same tenant", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    afterTest = () => warnSpy.mockRestore();
    const { env } = makeEnv(makeKv({}));
    const apiHandler = createSiteRoutingApiHandler(makeBase());

    const providerOwn = await createWorkerExport(makeProvider(apiHandler, "provider-401"), options).fetch(
      mcpRequest(),
      env,
      ctxWithProps()
    );
    const wrapper = await createWorkerExport(makeProvider(apiHandler, "api"), options).fetch(
      mcpRequest(),
      env,
      ctxWithProps()
    );

    expect(providerOwn.status).toBe(401);
    expect(wrapper.status).toBe(401);
    expect(resourceMetadata(wrapper)).toBeDefined();
    expect(resourceMetadata(wrapper)).toBe(resourceMetadata(providerOwn));
  });

  it("answers a dead sign-in with 401 + revoke end to end through createWorkerExport", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    afterTest = () => warnSpy.mockRestore();
    const { env, revokeGrant } = makeEnv(makeKv({}));
    const base = makeBase();
    const apiHandler = createSiteRoutingApiHandler(base);

    const response = await createWorkerExport(makeProvider(apiHandler, "api"), options).fetch(
      mcpRequest(),
      env,
      ctxWithProps()
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(revokeGrant).toHaveBeenCalledTimes(1);
    expect(revokeGrant).toHaveBeenCalledWith("grant-1", "user-1");
    expect(base.fetch).not.toHaveBeenCalled();
  });
});

describe("createSiteRoutingApiHandler — bare handler resource_metadata", () => {
  const PRM = "https://worker.example.com/.well-known/oauth-protected-resource";

  it.each([
    // 0.2.4 emits the root URL; worker-entry rewrites it to the tenant URL.
    ["a tenant path", "https://worker.example.com/at/abc/mcp", `${PRM}/at/abc`],
    ["the single-site path", "https://worker.example.com/mcp", PRM],
  ])("matches a 0.2.4 provider's rewritten string on %s", async (_label, requestUrl, expected) => {
    const { env } = makeEnv(makeKv({}));
    const errorSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await createSiteRoutingApiHandler(makeBase()).fetch(
        new Request(requestUrl, { method: "POST", headers: { Authorization: `Bearer ${BEARER}` } }),
        env,
        ctxWithProps()
      );

      const auth = response.headers.get("www-authenticate") ?? "";
      expect(auth.match(/resource_metadata="([^"]*)"/)?.[1]).toBe(expected);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("expired sign-in round trip: Durable Object delete → wrapper 401", () => {
  it("agrees on the KV key: once the DO deletes the entry, the wrapper 401s", async () => {
    const { deleteStoredUmbracoToken, storeUmbracoToken } = await import("../../auth/token-storage.js");
    const data = new Map<string, string>();
    const kv = {
      get: jest.fn(async (key: string) => data.get(key) ?? null),
      put: jest.fn(async (key: string, value: string) => {
        data.set(key, value);
      }),
      delete: jest.fn(async (key: string) => {
        data.delete(key);
      }),
    };
    const { env, revokeGrant } = makeEnv(kv as unknown as ReturnType<typeof makeKv>);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const handler = createSiteRoutingApiHandler(makeBase());

    try {
      // Login writes the entry through the real store path.
      await storeUmbracoToken(env.OAUTH_KV, TOKEN_KEY, {
        access_token: "access",
        refresh_token: "dead-refresh",
        token_type: "Bearer",
      } as Parameters<typeof storeUmbracoToken>[2]);
      expect((await handler.fetch(mcpRequest(), env, ctxWithProps())).status).toBe(200);

      // The DO drops it after Umbraco rejects the refresh token.
      expect(await deleteStoredUmbracoToken(env.OAUTH_KV, TOKEN_KEY, "dead-refresh")).toBe(true);

      const response = await handler.fetch(mcpRequest(), env, ctxWithProps());
      expect(response.status).toBe(401);
      expect(revokeGrant).toHaveBeenCalledWith("grant-1", "user-1");
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("failed session start: the same request gets a prompt error", () => {
  /** A KV backed by a Map, so the real store and delete paths agree on keys. */
  function makeMapKv() {
    const data = new Map<string, string>();
    return {
      get: jest.fn(async (key: string) => data.get(key) ?? null),
      put: jest.fn(async (key: string, value: string) => {
        data.set(key, value);
      }),
      delete: jest.fn(async (key: string) => {
        data.delete(key);
      }),
    };
  }

  async function signedIn() {
    const { storeUmbracoToken } = await import("../../auth/token-storage.js");
    const kv = makeMapKv();
    const { env, revokeGrant } = makeEnv(kv as unknown as ReturnType<typeof makeKv>);
    await storeUmbracoToken(env.OAUTH_KV, TOKEN_KEY, {
      access_token: "access",
      refresh_token: "dead-refresh",
      token_type: "Bearer",
    } as Parameters<Awaited<typeof import("../../auth/token-storage.js")>["storeUmbracoToken"]>[2]);
    return { env, kv, revokeGrant };
  }

  /** What the Durable Object does when Umbraco rejects the refresh: delete the entry, then fail. */
  const deleteEntry = async (env: HostedMcpEnv) => {
    const { deleteStoredUmbracoToken } = await import("../../auth/token-storage.js");
    await deleteStoredUmbracoToken(env.OAUTH_KV, TOKEN_KEY, "dead-refresh");
  };

  let warnSpy: ReturnType<typeof jest.spyOn>;
  beforeEach(() => {
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warnSpy.mockRestore());

  const expect401 = (response: Response, revokeGrant: ReturnType<typeof makeEnv>["revokeGrant"]) => {
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`error="invalid_token"`);
    expect(response.headers.get("www-authenticate")).toContain(
      `resource_metadata="https://worker.example.com/.well-known/oauth-protected-resource/at/abc"`
    );
    expect(revokeGrant).toHaveBeenCalledTimes(1);
    expect(revokeGrant).toHaveBeenCalledWith("grant-1", "user-1");
  };

  it("returns 401 when the session start throws after deleting the entry", async () => {
    const { env, revokeGrant } = await signedIn();
    const base = {
      fetch: jest.fn<FetchHandler>(async (_request, sessionEnv) => {
        await deleteEntry(sessionEnv);
        throw new Error("UmbracoSignInUnavailableError: sign-in unavailable");
      }),
    };

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps());

    expect401(response, revokeGrant);
  });

  it("returns 401 instead of a 5xx when the session answers with one after deleting the entry", async () => {
    const { env, revokeGrant } = await signedIn();
    const cancel = jest.fn(async () => undefined);
    const base = {
      fetch: jest.fn<FetchHandler>(async (_request, sessionEnv) => {
        await deleteEntry(sessionEnv);
        const response = new Response("internal error", { status: 500 });
        Object.defineProperty(response, "body", { value: { cancel } });
        return response;
      }),
    };

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps());

    expect401(response, revokeGrant);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rethrows the session's error when the entry is still there (e.g. Umbraco unreachable)", async () => {
    const { env, revokeGrant } = await signedIn();
    const failure = new Error("Umbraco unreachable");
    const base = { fetch: jest.fn<FetchHandler>(async () => { throw failure; }) };

    await expect(createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps())).rejects.toBe(failure);
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  it("passes a 5xx through when the entry is still there", async () => {
    const { env, revokeGrant } = await signedIn();
    const base = { fetch: jest.fn<FetchHandler>(async () => new Response("bad gateway", { status: 502 })) };

    const response = await createSiteRoutingApiHandler(base).fetch(mcpRequest(), env, ctxWithProps());

    expect(response.status).toBe(502);
    expect(await response.text()).toBe("bad gateway");
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  /** An initialize POST: no session id. */
  const initializeRequest = () => mcpRequest();

  /** A request inside a session the caller's sign-in started: carries the sealed id. */
  async function sessionRequest(): Promise<Request> {
    const { hashWithKey } = await import("../../telemetry/request-telemetry.js");
    const tag = await hashWithKey("mcp-session:s1", TOKEN_KEY);
    const request = mcpRequest();
    request.headers.set("mcp-session-id", `s1.${tag}`);
    return request;
  }

  /** A stream that yields `chunks` in order, then ends. Records whether it was cancelled. */
  function streamOf(chunks: Uint8Array[]) {
    const cancel = jest.fn<(reason?: unknown) => void>();
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      },
      cancel,
    });
    return { stream, cancel };
  }

  const bytes = (text: string) => new TextEncoder().encode(text);

  /** `McpAgent.serve()`'s answer to an initialize POST: 200 SSE with a fresh session id. */
  const sse = (body: BodyInit | null) =>
    new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", "mcp-session-id": "s1" },
    });

  const SESSION_START_FAILED =
    "The MCP session couldn't start. Try again; if it keeps failing, reconnect and check that the Umbraco site is reachable.";

  const expect502 = async (response: Response) => {
    expect(response.status).toBe(502);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(response.headers.get("retry-after")).toBeNull();
    const body = (await response.json()) as { jsonrpc: string; id: unknown; error: { message: string } };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBeNull();
    expect(body.error.message).toBe(SESSION_START_FAILED);
  };

  /** The 502-path warning lines. */
  const emptyStreamWarnings = () =>
    warnSpy.mock.calls.map((args: unknown[]) => String(args[0])).filter((l: string) => l.includes("empty stream"));

  it("returns 401 instead of an empty 200 when an initialize POST's session start deletes the entry", async () => {
    const { env, revokeGrant } = await signedIn();
    const base = {
      fetch: jest.fn<FetchHandler>(async (_request, sessionEnv) => {
        await deleteEntry(sessionEnv);
        return sse(streamOf([]).stream);
      }),
    };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());

    expect401(response, revokeGrant);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    expect(emptyStreamWarnings()).toHaveLength(0);
  });

  it("returns 502 instead of an empty 200 when the entry is still there", async () => {
    const { env, revokeGrant } = await signedIn();
    const hashedEnv = { ...env, TENANT_HASH_KEY: "tenant-hash-key" } as HostedMcpEnv;
    const base = { fetch: jest.fn<FetchHandler>(async () => sse(streamOf([]).stream)) };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), hashedEnv, ctxWithProps());

    await expect502(response);
    expect(revokeGrant).not.toHaveBeenCalled();
    const warnings = emptyStreamWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/login=[0-9a-f]{12}/);
    expect(warnings[0]).not.toContain(TOKEN_KEY);
    expect(warnings[0]).not.toContain("secret-1");
    expect(warnings[0]).not.toContain("read_error=");
  });

  it("returns 502 (fails open, no revoke) when the KV read after an empty stream throws", async () => {
    const { env, kv, revokeGrant } = await signedIn();
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const base = {
      fetch: jest.fn<FetchHandler>(async () => {
        kv.get.mockRejectedValueOnce(new Error("kv unavailable"));
        return sse(streamOf([]).stream);
      }),
    };

    try {
      const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());

      await expect502(response);
      expect(revokeGrant).not.toHaveBeenCalled();
      expect(emptyStreamWarnings()).toHaveLength(1);
      // The post-forward read actually ran and hit the failure (not skipped).
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("treats a null body as an empty stream", async () => {
    const { env, revokeGrant } = await signedIn();
    const base = { fetch: jest.fn<FetchHandler>(async () => sse(null)) };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());

    await expect502(response);
    expect(revokeGrant).not.toHaveBeenCalled();
  });

  it("treats a stream whose read fails before any byte as empty, logging the error's name only", async () => {
    const { env } = await signedIn();
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError("socket closed"));
      },
    });
    const base = { fetch: jest.fn<FetchHandler>(async () => sse(failing)) };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());

    await expect502(response);
    const warnings = emptyStreamWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("read_error=TypeError");
    expect(warnings[0]).not.toContain("socket closed");
  });

  it("passes a stream with data through byte for byte, with the session id sealed", async () => {
    const { env, revokeGrant } = await signedIn();
    const chunks = ["event: message\n", "data: {\"jsonrpc\":\"2.0\"}\n\n"];
    const base = {
      fetch: jest.fn<FetchHandler>(async () => sse(streamOf(chunks.map(bytes)).stream)),
    };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("mcp-session-id")).toMatch(/^s1\.[0-9a-f]+$/);
    expect(await response.text()).toBe(chunks.join(""));
    expect(revokeGrant).not.toHaveBeenCalled();
    expect(emptyStreamWarnings()).toHaveLength(0);
  });

  it("skips zero-length chunks before the first data", async () => {
    const { env } = await signedIn();
    const base = {
      fetch: jest.fn<FetchHandler>(async () => sse(streamOf([new Uint8Array(0), bytes("event: message\n\n")]).stream)),
    };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("event: message\n\n");
  });

  it("cancels the session's stream when the client cancels the returned body", async () => {
    const { env } = await signedIn();
    // Stays open after its first chunk, as a live session's stream does.
    const cancel = jest.fn<(reason?: unknown) => void>();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes("event: message\n\n"));
      },
      cancel,
    });
    const base = { fetch: jest.fn<FetchHandler>(async () => sse(stream)) };

    const response = await createSiteRoutingApiHandler(base).fetch(initializeRequest(), env, ctxWithProps());
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("event: message\n\n");
    await reader.cancel("client gone");

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith("client gone");
  });

  it.each([
    ["an empty body", () => new Response("", { status: 200 })],
    ["an empty stream", () => new Response(streamOf([]).stream, { status: 200 })],
  ])("passes an empty 200 to a request that carries a session id through (%s)", async (_label, makeResponse) => {
    const { env, revokeGrant } = await signedIn();
    const base = { fetch: jest.fn<FetchHandler>(async () => makeResponse()) };

    const response = await createSiteRoutingApiHandler(base).fetch(await sessionRequest(), env, ctxWithProps());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect(revokeGrant).not.toHaveBeenCalled();
    expect(emptyStreamWarnings()).toHaveLength(0);
  });

  it("does not read ahead on a 200 to a request that carries a session id", async () => {
    const { env } = await signedIn();
    // A live session stream that hasn't sent anything yet: reading ahead would wait forever.
    const idle = new ReadableStream<Uint8Array>({ start() {} });
    const base = { fetch: jest.fn<FetchHandler>(async () => new Response(idle, { status: 200 })) };

    const pending = createSiteRoutingApiHandler(base).fetch(await sessionRequest(), env, ctxWithProps());
    const timedOut = Symbol("timed out");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      pending,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), 500);
      }),
    ]);
    clearTimeout(timer);

    expect(result).not.toBe(timedOut);
    const response = result as Response;
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  describe("extra lookup after the session answers", () => {
    const lookupsAfter = async (
      makeResponse: () => Response,
      makeRequest: () => Request | Promise<Request>
    ) => {
      const { env, kv } = await signedIn();
      const request = await makeRequest();
      kv.get.mockClear();
      const base = { fetch: jest.fn<FetchHandler>(async () => makeResponse()) };
      await createSiteRoutingApiHandler(base).fetch(request, env, ctxWithProps());
      return kv.get.mock.calls.length;
    };
    const status = (code: number) => () => new Response("", { status: code });

    it("does no extra lookup after a 200 to a request that carries a valid session id", async () => {
      const once = await lookupsAfter(status(404), initializeRequest);
      expect(once).toBeGreaterThan(0);
      expect(await lookupsAfter(status(200), sessionRequest)).toBe(once);
    });

    it("does no extra lookup after an initialize 200 whose stream carries data", async () => {
      const once = await lookupsAfter(status(404), initializeRequest);
      expect(await lookupsAfter(() => sse("event: message\n\n"), initializeRequest)).toBe(once);
    });

    it("does exactly one extra lookup after an initialize 200 whose stream ends empty", async () => {
      const once = await lookupsAfter(status(404), initializeRequest);
      expect(await lookupsAfter(status(200), initializeRequest)).toBe(once * 2);
    });

    it("does one extra lookup after a 5xx, none after a 404", async () => {
      const once = await lookupsAfter(status(404), initializeRequest);
      expect(await lookupsAfter(status(500), initializeRequest)).toBe(once * 2);
      expect(await lookupsAfter(status(500), sessionRequest)).toBe(once * 2);
    });
  });
});
