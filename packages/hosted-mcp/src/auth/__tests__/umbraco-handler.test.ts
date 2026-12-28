import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import type { HostedMcpEnv, OAuthAuthRequest } from "../../types/env.js";
import type { SiteConfig } from "../../types/multi-site.js";
import type { ConsentChoices } from "../../types/auth.js";

// ============================================================================
// Mocks — jest.unstable_mockModule for ESM + dynamic import
// ============================================================================

const mockStoreOAuthState = jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
const mockConsumeOAuthState = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown> | null>>();
const mockStoreUmbracoToken = jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
const mockStoreLogoutRedirect = jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
const mockConsumeLogoutRedirect = jest.fn<(...args: unknown[]) => Promise<string | null>>();
const mockMarkClientAuthed = jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined);
const mockIsClientAuthed = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(false);

jest.unstable_mockModule("../token-storage.js", () => ({
  getBackofficeEndpoints: (baseUrl: string, serverUrl?: string) => {
    const browserBase = baseUrl.replace(/\/$/, "");
    const serverBase = serverUrl ? serverUrl.replace(/\/$/, "") : browserBase;
    return {
      authorization_endpoint: `${browserBase}/umbraco/management/api/v1/security/back-office/authorize`,
      token_endpoint: `${serverBase}/umbraco/management/api/v1/security/back-office/token`,
      signout_endpoint: `${browserBase}/umbraco/management/api/v1/security/back-office/signout`,
    };
  },
  storeOAuthState: mockStoreOAuthState,
  consumeOAuthState: mockConsumeOAuthState,
  storeUmbracoToken: mockStoreUmbracoToken,
  storeLogoutRedirect: mockStoreLogoutRedirect,
  consumeLogoutRedirect: mockConsumeLogoutRedirect,
  markClientAuthed: mockMarkClientAuthed,
  isClientAuthed: mockIsClientAuthed,
  parseOAuthErrorCode: (body: string) => {
    try {
      return (JSON.parse(body) as { error?: string }).error;
    } catch {
      return undefined;
    }
  },
}));

const mockConsentResponse = jest.fn<(...args: unknown[]) => Response>();

jest.unstable_mockModule("../consent.js", () => ({
  consentResponse: mockConsentResponse,
}));

// Mock global fetch for token exchange
const mockFetch = jest.fn<typeof fetch>();
globalThis.fetch = mockFetch;

// Dynamic import after mocks are set up
const handlerModule = await import("../umbraco-handler.js");
const { createCallbackHandler, createLogoutCallbackHandler, authRequestDigest } = handlerModule;

// A consent state is tied to the authorization request its screen was
// rendered for. Most tests submit a consent form without rendering it first,
// so the stored consent state (see the `consumeOAuthState` mock) carries the
// digest of whichever request the handler was last called with.
let lastRequestDigest = "";
const createAuthorizeHandler: typeof handlerModule.createAuthorizeHandler = (env, options) => {
  const handler = handlerModule.createAuthorizeHandler(env, options);
  return async (request, authRequest) => {
    lastRequestDigest = await authRequestDigest(authRequest);
    return handler(request, authRequest);
  };
};
const { flowCookieName, FlowBindingError } = await import("../flow-cookies.js");

// ============================================================================
// Test Helpers
// ============================================================================

function createMockKV() {
  return {
    get: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(null),
    put: jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
    delete: jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
  };
}

function createMockEnv(overrides: Partial<HostedMcpEnv> = {}): HostedMcpEnv {
  return {
    UMBRACO_BASE_URL: "https://umbraco.example.com",
    UMBRACO_OAUTH_CLIENT_ID: "test-client-id",
    UMBRACO_OAUTH_CLIENT_SECRET: "test-client-secret",
    COOKIE_ENCRYPTION_KEY: "abc123def456",
    OAUTH_KV: createMockKV() as unknown as KVNamespace,
    MCP_AGENT: {} as DurableObjectNamespace,
    OAUTH_PROVIDER: {} as HostedMcpEnv["OAUTH_PROVIDER"],
    ...overrides,
  };
}

function createMockAuthRequest(
  overrides: Partial<OAuthAuthRequest> = {}
): OAuthAuthRequest {
  return {
    responseType: "code",
    clientId: "mcp-client-1",
    redirectUri: "https://client.example.com/callback",
    scope: ["openid", "offline_access"],
    state: "client-state-abc",
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    codeChallengeMethod: "S256",
    ...overrides,
  };
}

// Fixed consent state token for tests — must match KV setup in each test
const TEST_CONSENT_STATE = "test-consent-state-token";

/** The consent cookie a browser sends back after being shown the consent screen. */
function consentCookie(state: string = TEST_CONSENT_STATE): string {
  return `${flowCookieName("consent", state)}=${state}`;
}

/** A callback request from the browser that approved consent (carries the state cookie). */
function callbackRequest(url: string): Request {
  const state = new URL(url).searchParams.get("state");
  return new Request(url, {
    headers: state ? { Cookie: `${flowCookieName("state", state)}=${state}` } : {},
  });
}

function createApproveFormBody(
  fields: Record<string, string | string[]> = {}
): FormData {
  const form = new FormData();
  form.set("action", "approve");
  form.set("state", TEST_CONSENT_STATE);
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) {
      for (const v of value) {
        form.append(key, v);
      }
    } else {
      form.set(key, value);
    }
  }
  return form;
}

function createJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status < 400 ? "OK" : "Error",
    headers: { "Content-Type": "application/json" },
  });
}

// ============================================================================
// Reset
// ============================================================================

beforeEach(() => {
  mockStoreOAuthState.mockClear();
  mockConsumeOAuthState.mockClear().mockImplementation((async (_kv: unknown, key: string) => {
    // Return valid consent state for CSRF validation on POST
    if (key.startsWith("consent:")) {
      return { clientId: "mcp-client-1", requestDigest: lastRequestDigest };
    }
    return null;
  }) as never);
  mockStoreUmbracoToken.mockClear();
  mockStoreLogoutRedirect.mockClear();
  mockConsumeLogoutRedirect.mockClear();
  mockMarkClientAuthed.mockClear();
  mockIsClientAuthed.mockClear().mockResolvedValue(false);
  mockConsentResponse.mockClear();
  mockFetch.mockReset();

  // Default: consentResponse returns an HTML response
  mockConsentResponse.mockReturnValue(
    new Response("<html>consent</html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    })
  );
});

// ============================================================================
// createAuthorizeHandler
// ============================================================================

describe("createAuthorizeHandler", () => {
  describe("GET (consent screen)", () => {
    it("returns 200 HTML consent response", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "GET",
      });

      const response = await handler(request, createMockAuthRequest());

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("text/html");
    });

    it("stores consent state in KV with consent: prefix", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "GET",
      });
      const authRequest = createMockAuthRequest();

      await handler(request, authRequest);

      expect(mockStoreOAuthState).toHaveBeenCalledTimes(1);
      const [kv, stateKey, data] = mockStoreOAuthState.mock.calls[0] as [
        unknown,
        string,
        Record<string, unknown>,
      ];
      expect(kv).toBe(env.OAUTH_KV);
      expect(stateKey).toMatch(/^consent:/);
      expect(data).toEqual({
        clientId: authRequest.clientId,
        requestDigest: await authRequestDigest(authRequest),
      });
    });

    it("sends only scopes this server supports to the consent screen", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", { method: "GET" });

      await handler(
        request,
        createMockAuthRequest({ scope: ["openid", "Full access to your bank account"] })
      );

      const [consentOptions] = mockConsentResponse.mock.calls[0] as [{ scopes: string[] }];
      expect(consentOptions.scopes).toEqual(["openid"]);
    });

    it("shows the supported scopes when the client requested none of them", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", { method: "GET" });

      await handler(request, createMockAuthRequest({ scope: ["anything"] }));

      const [consentOptions] = mockConsentResponse.mock.calls[0] as [{ scopes: string[] }];
      expect(consentOptions.scopes).toEqual(["openid", "offline_access"]);
    });

    it("passes correct options to consentResponse", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, {
        serverName: "My Server",
      });
      const request = new Request(
        "https://worker.example.com/authorize?foo=1",
        { method: "GET" }
      );
      const authRequest = createMockAuthRequest({
        clientId: "my-client",
        scope: ["openid"],
        redirectUri: "https://client.test/cb",
      });

      await handler(request, authRequest);

      expect(mockConsentResponse).toHaveBeenCalledTimes(1);
      const opts = mockConsentResponse.mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(opts.clientName).toBeUndefined();
      expect(opts.clientId).toBe("my-client");
      expect(opts.umbracoBaseUrl).toBe("https://umbraco.example.com");
      expect(opts.scopes).toEqual(["openid"]);
      expect(opts.redirectUri).toBe("https://client.test/cb");
      expect(opts.actionUrl).toBe(
        "https://worker.example.com/authorize?foo=1"
      );
      expect(opts.serverName).toBe("My Server");
    });

    it("uses default scopes when authRequest.scope is empty", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "GET",
      });
      const authRequest = createMockAuthRequest({ scope: [] });

      await handler(request, authRequest);

      const opts = mockConsentResponse.mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(opts.scopes).toEqual(["openid", "offline_access"]);
    });
  });

  describe("POST — deny", () => {
    it("redirects to redirectUri with error=access_denied", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const form = new FormData();
      form.set("action", "deny");
      form.set("state", TEST_CONSENT_STATE);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: form,
      });
      const authRequest = createMockAuthRequest({
        redirectUri: "https://client.example.com/cb",
        state: "client-xyz",
      });

      const response = await handler(request, authRequest);

      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("Location")!);
      expect(location.origin + location.pathname).toBe(
        "https://client.example.com/cb"
      );
      expect(location.searchParams.get("error")).toBe("access_denied");
      expect(location.searchParams.get("state")).toBe("client-xyz");
    });

    it("omits state param when authRequest.state is empty", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const form = new FormData();
      form.set("action", "deny");
      form.set("state", TEST_CONSENT_STATE);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: form,
      });
      const authRequest = createMockAuthRequest({ state: "" });

      const response = await handler(request, authRequest);

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.has("state")).toBe(false);
    });
  });

  describe("POST — approve (single-site)", () => {
    it("redirects 302 to Umbraco authorize endpoint", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      const response = await handler(request, createMockAuthRequest());

      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("Location")!);
      expect(location.origin).toBe("https://umbraco.example.com");
      expect(location.pathname).toBe(
        "/umbraco/management/api/v1/security/back-office/authorize"
      );
    });

    it("includes required OAuth params in redirect URL", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("response_type")).toBe("code");
      expect(location.searchParams.get("client_id")).toBe("test-client-id");
      expect(location.searchParams.get("redirect_uri")).toBe(
        "https://worker.example.com/callback"
      );
      expect(location.searchParams.get("scope")).toBe(
        "openid offline_access"
      );
      expect(location.searchParams.get("state")).toBeTruthy();
      expect(location.searchParams.get("code_challenge")).toBeTruthy();
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    });

    it("does not set prompt=login on approve redirect", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.has("prompt")).toBe(false);
    });

    it("stores state in KV with authRequest, codeVerifier, and site credentials", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const authRequest = createMockAuthRequest();
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      await handler(request, authRequest);

      expect(mockStoreOAuthState).toHaveBeenCalledTimes(1);
      const [kv, , data] = mockStoreOAuthState.mock.calls[0] as [
        unknown,
        string,
        Record<string, unknown>,
      ];
      expect(kv).toBe(env.OAUTH_KV);
      // A request without `resource` is granted for this Worker's own origin.
      expect(data.authRequest).toEqual({
        ...authRequest,
        resource: "https://worker.example.com",
      });
      expect(data.codeVerifier).toBeTruthy();
      expect(typeof data.codeVerifier).toBe("string");
      expect(data.siteClientId).toBe("test-client-id");
      expect(data.siteClientSecret).toBe("test-client-secret");
      expect(data.siteBaseUrl).toBe("https://umbraco.example.com");
    });

    it("keeps the resource the client sent when it is on this origin", async () => {
      const handler = createAuthorizeHandler(createMockEnv());
      const authRequest = createMockAuthRequest({ resource: "https://worker.example.com/mcp" });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      await handler(request, authRequest);

      const [, , data] = mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>];
      expect((data.authRequest as OAuthAuthRequest).resource).toBe("https://worker.example.com/mcp");
    });

    it.each(["GET", "POST"])(
      "refuses a %s for a resource on another origin",
      async (method) => {
        const handler = createAuthorizeHandler(createMockEnv());
        const response = await handler(
          new Request("https://worker.example.com/authorize", {
            method,
            ...(method === "POST"
              ? { headers: { Cookie: consentCookie() }, body: createApproveFormBody() }
              : {}),
          }),
          createMockAuthRequest({
            resource: ["https://worker.example.com/mcp", "https://other.example.com/mcp"],
          })
        );

        expect(response.status).toBe(400);
        expect(((await response.json()) as { error: string }).error).toBe("invalid_target");
        expect(mockStoreOAuthState).not.toHaveBeenCalled();
      }
    );
  });

  describe("POST — reauth", () => {
    it("redirects to Umbraco signout endpoint", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const form = new FormData();
      form.set("action", "reauth");
      form.set("state", TEST_CONSENT_STATE);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: form,
      });

      const response = await handler(request, createMockAuthRequest());

      expect(response.status).toBe(302);
      const location = new URL(response.headers.get("Location")!);
      expect(location.origin).toBe("https://umbraco.example.com");
      expect(location.pathname).toBe(
        "/umbraco/management/api/v1/security/back-office/signout"
      );
    });

    it("includes post_logout_redirect_uri, state, and client_id in signout URL", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const form = new FormData();
      form.set("action", "reauth");
      form.set("state", TEST_CONSENT_STATE);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: form,
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("post_logout_redirect_uri")).toBe(
        "https://worker.example.com/logout-callback"
      );
      expect(location.searchParams.get("state")).toBeTruthy();
      expect(location.searchParams.get("client_id")).toBe("test-client-id");
    });

    it("stores logout redirect URL in KV", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const form = new FormData();
      form.set("action", "reauth");
      form.set("state", TEST_CONSENT_STATE);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: form,
      });

      await handler(request, createMockAuthRequest());

      expect(mockStoreLogoutRedirect).toHaveBeenCalledTimes(1);
      const [kv, key, url] = mockStoreLogoutRedirect.mock.calls[0] as [
        unknown,
        string,
        string,
      ];
      expect(kv).toBe(env.OAUTH_KV);
      expect(typeof key).toBe("string");
      expect(url).toContain("/umbraco/management/api/v1/security/back-office/authorize");
    });

    it("stores OAuth state in KV (same as approve)", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const form = new FormData();
      form.set("action", "reauth");
      form.set("state", TEST_CONSENT_STATE);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: form,
      });

      await handler(request, createMockAuthRequest());

      expect(mockStoreOAuthState).toHaveBeenCalledTimes(1);
    });
  });

  describe("GET — showReauthButton", () => {
    it("does not pass showReauthButton when option is not set", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "GET",
      });

      await handler(request, createMockAuthRequest());

      const opts = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(opts.showReauthButton).toBe(false);
    });

    it("passes showReauthButton=true when option is set and client has authed before", async () => {
      const env = createMockEnv();
      mockIsClientAuthed.mockResolvedValue(true);
      const handler = createAuthorizeHandler(env, { showReauthButton: true });
      const request = new Request("https://worker.example.com/authorize", {
        method: "GET",
      });

      await handler(request, createMockAuthRequest());

      const opts = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(opts.showReauthButton).toBe(true);
      expect(mockIsClientAuthed).toHaveBeenCalledWith(env.OAUTH_KV, "mcp-client-1");
    });

    it("passes showReauthButton=false when option is set but client has not authed before", async () => {
      const env = createMockEnv();
      mockIsClientAuthed.mockResolvedValue(false);
      const handler = createAuthorizeHandler(env, { showReauthButton: true });
      const request = new Request("https://worker.example.com/authorize", {
        method: "GET",
      });

      await handler(request, createMockAuthRequest());

      const opts = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(opts.showReauthButton).toBe(false);
    });
  });

  describe("POST — approve with consent choices", () => {
    it("stores selectedModes from form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["content", "media"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).toEqual(
        expect.objectContaining({
          selectedModes: ["content", "media"],
        })
      );
    });

    it("stores readOnly=true from form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({ readOnly: "true" }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).toEqual(
        expect.objectContaining({ readOnly: true })
      );
    });

    it("stores selectedCollections from form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["content"],
          "selectedCollections[]": ["document", "media"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).toEqual(
        expect.objectContaining({
          selectedCollections: ["document", "media"],
        })
      );
    });

    it("omits selectedCollections when none in form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["content"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).not.toHaveProperty("selectedCollections");
    });

    it("stores selectedSlices from form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedSlices[]": ["read", "list"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).toEqual(
        expect.objectContaining({
          selectedSlices: ["read", "list"],
        })
      );
    });

    it("omits selectedSlices when none in form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["content"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).not.toHaveProperty("selectedSlices");
    });

    it("stores consentChoices as undefined when no choices in form", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      expect(data.consentChoices).toBeUndefined();
    });

    it("splits prefixed modes into chainedModeSelections", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["content", "demo:alerts", "demo:reporting"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      const choices = data.consentChoices as ConsentChoices;
      expect(choices.selectedModes).toEqual(["content"]);
      expect(choices.chainedModeSelections).toEqual({
        demo: ["alerts", "reporting"],
      });
    });

    it("splits prefixed collections into chainedCollectionSelections", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["demo:alerts"],
          "selectedCollections[]": ["document", "demo:notification"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      const choices = data.consentChoices as ConsentChoices;
      expect(choices.selectedCollections).toEqual(["document"]);
      expect(choices.chainedCollectionSelections).toEqual({
        demo: ["notification"],
      });
    });

    it("handles only chained modes with no main modes", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["demo:alerts"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      const choices = data.consentChoices as ConsentChoices;
      expect(choices.selectedModes).toBeUndefined();
      expect(choices.chainedModeSelections).toEqual({
        demo: ["alerts"],
      });
    });

    it("handles multiple chained server prefixes", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({
          "selectedModes[]": ["demo:alerts", "forms:forms"],
        }),
      });

      await handler(request, createMockAuthRequest());

      const data = (
        mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>]
      )[2];
      const choices = data.consentChoices as ConsentChoices;
      expect(choices.chainedModeSelections).toEqual({
        demo: ["alerts"],
        forms: ["forms"],
      });
    });
  });

  describe("POST — approve (multi-site)", () => {
    const sites: SiteConfig[] = [
      {
        id: "prod",
        displayName: "Production",
        baseUrl: "https://prod.umbraco.com",
        oauthClientId: "prod-client",
        oauthClientSecret: "prod-secret",
      },
      {
        id: "staging",
        displayName: "Staging",
        baseUrl: "https://staging.umbraco.com",
        oauthClientId: "staging-client",
      },
    ];

    it.each([
      ["no site", {}],
      ["a site that isn't configured", { siteId: "not-a-site" }],
    ])("rejects an approval with %s instead of falling back to the env-level Umbraco", async (_label, fields) => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { sites });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(fields),
      });

      const response = await handler(request, createMockAuthRequest());

      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(mockStoreOAuthState).not.toHaveBeenCalled();
    });

    it("records the site's callback path in state, matching the redirect_uri sent to Umbraco", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { sites });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({ siteId: "prod" }),
      });

      const response = await handler(request, createMockAuthRequest());

      const [, , data] = mockStoreOAuthState.mock.calls[0] as [unknown, string, Record<string, unknown>];
      expect(data.callbackPath).toBe("/callback/prod");
      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("redirect_uri")).toBe("https://worker.example.com/callback/prod");
    });

    it("uses site-specific baseUrl in redirect", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { sites });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({ siteId: "prod" }),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.origin).toBe("https://prod.umbraco.com");
    });

    it("uses site-specific oauthClientId as client_id param", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { sites });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({ siteId: "prod" }),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("client_id")).toBe("prod-client");
    });

    it("includes siteId in callback URL path", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { sites });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody({ siteId: "staging" }),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("redirect_uri")).toBe(
        "https://worker.example.com/callback/staging"
      );
    });
  });

  describe("custom scopes", () => {
    it("uses default scopes openid offline_access", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env);
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("scope")).toBe(
        "openid offline_access"
      );
    });

    it("uses custom scopes from options", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, {
        scopes: ["openid", "profile", "email"],
      });
      const request = new Request("https://worker.example.com/authorize", {
        method: "POST",
        headers: { Cookie: consentCookie() },
        body: createApproveFormBody(),
      });

      const response = await handler(request, createMockAuthRequest());

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("scope")).toBe(
        "openid profile email"
      );
    });
  });
});

// ============================================================================
// createCallbackHandler
// ============================================================================

describe("createCallbackHandler", () => {
  /** Builds stored state as returned by consumeOAuthState */
  function makeStoredState(
    overrides: Record<string, unknown> = {}
  ): Record<string, unknown> {
    return {
      authRequest: createMockAuthRequest(),
      codeVerifier: "test-code-verifier-123",
      siteClientId: "test-client-id",
      siteClientSecret: "test-client-secret",
      siteBaseUrl: "https://umbraco.example.com",
      callbackPath: "/callback",
      ...overrides,
    };
  }

  describe("happy path", () => {
    it("exchanges code for tokens and returns props + authRequest", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(makeStoredState());
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "umbraco-access-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "umbraco-refresh-token",
        })
      );

      const handler = createCallbackHandler(env);
      const request = callbackRequest(
        "https://worker.example.com/callback?code=auth-code-123&state=test-state"
      );

      const result = await handler(request);

      expect(result.props.umbracoTokenKey).toBeTruthy();
      // The mocked current-user lookup returns no id, so the grant gets an id
      // unique to this sign-in (never a shared value).
      expect(result.props.userId).toMatch(/^login-[0-9a-f]{32}$/);
      expect(result.authRequest.clientId).toBe("mcp-client-1");
    });

    it("consumes state from KV (get + delete)", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(makeStoredState());
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=abc&state=xyz"
        )
      );

      expect(mockConsumeOAuthState).toHaveBeenCalledWith(
        env.OAUTH_KV,
        "xyz"
      );
    });

    it("calls Umbraco token endpoint with correct params", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(makeStoredState());
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=my-code&state=my-state"
        )
      );

      // The token exchange, then the current-user lookup.
      expect(mockFetch).toHaveBeenCalledTimes(2);
      const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        "https://umbraco.example.com/umbraco/management/api/v1/security/back-office/token"
      );
      expect(opts.method).toBe("POST");

      const body = opts.body as string;
      const params = new URLSearchParams(body);
      expect(params.get("grant_type")).toBe("authorization_code");
      expect(params.get("code")).toBe("my-code");
      expect(params.get("client_id")).toBe("test-client-id");
      expect(params.get("code_verifier")).toBe("test-code-verifier-123");
      expect(params.get("redirect_uri")).toBe(
        "https://worker.example.com/callback"
      );
    });

    it("stores tokens in KV with storeUmbracoToken", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(makeStoredState());
      const tokens = {
        access_token: "access-tok",
        token_type: "Bearer",
        expires_in: 3600,
      };
      mockFetch.mockResolvedValue(createJsonResponse(200, tokens));

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=c&state=s"
        )
      );

      expect(mockStoreUmbracoToken).toHaveBeenCalledTimes(1);
      const [kv, tokenKey, storedTokens] = mockStoreUmbracoToken.mock
        .calls[0] as [unknown, string, unknown];
      expect(kv).toBe(env.OAUTH_KV);
      expect(typeof tokenKey).toBe("string");
      expect((tokenKey as string).length).toBeGreaterThan(0);
      expect(storedTokens).toEqual(tokens);
    });
  });

  describe("grant user", () => {
    /** Token endpoint returns tokens; /user/current returns `user` (or `status`). */
    function umbracoResponds(user: Record<string, unknown> | null, status = 200) {
      mockFetch.mockImplementation((async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith("/user/current")) {
          expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer umbraco-access");
          return createJsonResponse(status, user ?? {});
        }
        return createJsonResponse(200, { access_token: "umbraco-access", token_type: "Bearer" });
      }) as typeof fetch);
    }

    async function signIn(siteBaseUrl?: string) {
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState(siteBaseUrl ? { siteBaseUrl } : {})
      );
      const handler = createCallbackHandler(createMockEnv());
      return handler(callbackRequest("https://worker.example.com/callback?code=c&state=s"));
    }

    it("identifies the grant by the signed-in Umbraco user, without embedding their id", async () => {
      umbracoResponds({ id: "user-guid-1", name: "Ada", email: "ada@example.com" });
      const result = await signIn();
      expect(result.props.userId).toMatch(/^[0-9a-f]{32}$/);
      expect(result.props.userId).not.toContain("user-guid-1");
      expect(Object.keys(result.props).sort()).toEqual(["consentChoices", "umbracoTokenKey", "userId"]);
    });

    it("gives the same user the same id on each sign-in, so a new grant replaces their old one", async () => {
      umbracoResponds({ id: "user-guid-1" });
      const first = await signIn();
      const second = await signIn();
      expect(second.props.userId).toBe(first.props.userId);
    });

    it("gives different users different ids", async () => {
      umbracoResponds({ id: "user-guid-1" });
      const first = await signIn();
      umbracoResponds({ id: "user-guid-2" });
      const second = await signIn();
      expect(second.props.userId).not.toBe(first.props.userId);
    });

    it("scopes the id to the site, since Umbraco user ids can repeat across installs", async () => {
      umbracoResponds({ id: "same-default-admin-id" });
      const siteA = await signIn("https://site-a.example.com");
      const siteB = await signIn("https://site-b.example.com");
      expect(siteB.props.userId).not.toBe(siteA.props.userId);
    });

    it("falls back to an id unique to the sign-in when the user can't be looked up", async () => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        umbracoResponds(null, 500);
        const first = await signIn();
        const second = await signIn();
        expect(first.props.userId).toMatch(/^login-[0-9a-f]{32}$/);
        expect(second.props.userId).not.toBe(first.props.userId);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe("confidential client", () => {
    it("includes client_secret in token exchange", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({ siteClientSecret: "the-secret" })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=c&state=s"
        )
      );

      const body = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
        .body as string;
      const params = new URLSearchParams(body);
      expect(params.get("client_secret")).toBe("the-secret");
    });
  });

  describe("public client", () => {
    it("omits client_secret when not present in state", async () => {
      const env = createMockEnv({ UMBRACO_OAUTH_CLIENT_SECRET: undefined });
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({ siteClientSecret: undefined })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=c&state=s"
        )
      );

      const body = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
        .body as string;
      const params = new URLSearchParams(body);
      expect(params.has("client_secret")).toBe(false);
    });
  });

  describe("consent choices passthrough", () => {
    it("returns consentChoices from stored state in props", async () => {
      const choices: ConsentChoices = {
        selectedModes: ["content"],
        readOnly: true,
      };
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({ consentChoices: choices })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      const result = await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=c&state=s"
        )
      );

      expect(result.props.consentChoices).toEqual(choices);
    });

    it("returns undefined consentChoices when not present in state", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({ consentChoices: undefined })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      const result = await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=c&state=s"
        )
      );

      expect(result.props.consentChoices).toBeUndefined();
    });
  });

  describe("multi-site callback", () => {
    it("uses site-specific credentials from state for token exchange", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({
          siteClientId: "prod-client",
          siteClientSecret: "prod-secret",
          siteBaseUrl: "https://prod.umbraco.com",
          consentChoices: { siteId: "prod" } as ConsentChoices,
          callbackPath: "/callback/prod",
        })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback/prod?code=c&state=s"
        )
      );

      const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        "https://prod.umbraco.com/umbraco/management/api/v1/security/back-office/token"
      );

      const body = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
        .body as string;
      const params = new URLSearchParams(body);
      expect(params.get("client_id")).toBe("prod-client");
      expect(params.get("client_secret")).toBe("prod-secret");
    });

    it("uses siteId in callback redirect_uri when consent choices have one", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({
          consentChoices: { siteId: "staging" } as ConsentChoices,
          callbackPath: "/callback/staging",
        })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback/staging?code=c&state=s"
        )
      );

      const body = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
        .body as string;
      const params = new URLSearchParams(body);
      expect(params.get("redirect_uri")).toBe(
        "https://worker.example.com/callback/staging"
      );
    });

    it("uses callbackId over siteId in the reconstructed redirect_uri when consent choices carry one", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(
        makeStoredState({
          consentChoices: {
            siteId: "my-project.uksouth01",
            callbackId: "my-project",
          } as ConsentChoices,
          callbackPath: "/callback/my-project",
        })
      );
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback/my-project?code=c&state=s"
        )
      );

      const body = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
        .body as string;
      const params = new URLSearchParams(body);
      expect(params.get("redirect_uri")).toBe(
        "https://worker.example.com/callback/my-project"
      );
    });
  });

  describe("callback path must match the site the sign-in started for", () => {
    function stateFor(callbackPath: string | undefined, siteId?: string) {
      return makeStoredState({
        ...(callbackPath ? { callbackPath } : {}),
        ...(siteId ? { consentChoices: { siteId } as ConsentChoices } : {}),
      });
    }

    it("rejects a code that comes back on another site's callback path, before any token exchange", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(stateFor("/callback/tenant-a", "tenant-a"));

      const handler = createCallbackHandler(env);
      await expect(
        handler(callbackRequest("https://worker.example.com/callback/tenant-b?code=c&state=s"))
      ).rejects.toThrow("does not match the site");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects the plain /callback when the sign-in was started for a site", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(stateFor("/callback/tenant-a", "tenant-a"));

      const handler = createCallbackHandler(env);
      await expect(
        handler(callbackRequest("https://worker.example.com/callback?code=c&state=s"))
      ).rejects.toThrow("does not match the site");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects a site path when the sign-in was single-site", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(stateFor("/callback"));

      const handler = createCallbackHandler(env);
      await expect(
        handler(callbackRequest("https://worker.example.com/callback/tenant-a?code=c&state=s"))
      ).rejects.toThrow("does not match the site");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("uses the stored callback path as the token exchange redirect_uri", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(stateFor("/callback/region-qualified", "tenant-a"));
      mockFetch.mockResolvedValue(createJsonResponse(200, { access_token: "tok", token_type: "Bearer" }));

      const handler = createCallbackHandler(env);
      await handler(callbackRequest("https://worker.example.com/callback/region-qualified?code=c&state=s"));

      const body = (mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string;
      expect(new URLSearchParams(body).get("redirect_uri")).toBe(
        "https://worker.example.com/callback/region-qualified"
      );
    });

    it("rejects a state stored before the callback path was recorded, even on the matching path", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue({
        ...makeStoredState({ consentChoices: { siteId: "tenant-a" } as ConsentChoices }),
        callbackPath: undefined,
      });

      const handler = createCallbackHandler(env);
      await expect(
        handler(callbackRequest("https://worker.example.com/callback/tenant-a?code=c&state=s"))
      ).rejects.toThrow("does not match the site");
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("error paths", () => {
    it("throws with Umbraco error when error query param is present", async () => {
      const env = createMockEnv();
      const handler = createCallbackHandler(env);

      await expect(
        handler(
          callbackRequest(
            "https://worker.example.com/callback?error=invalid_scope&error_description=Bad+scope"
          )
        )
      ).rejects.toThrow(/^Umbraco ended the sign-in with an error$/);
    });

    it("throws 'Missing code or state' when code is missing", async () => {
      const env = createMockEnv();
      const handler = createCallbackHandler(env);

      await expect(
        handler(
          callbackRequest("https://worker.example.com/callback?state=s")
        )
      ).rejects.toThrow("Missing code or state");
    });

    it("throws 'Missing code or state' when state is missing", async () => {
      const env = createMockEnv();
      const handler = createCallbackHandler(env);

      await expect(
        handler(
          callbackRequest("https://worker.example.com/callback?code=c")
        )
      ).rejects.toThrow("Missing code or state");
    });

    it("throws 'Invalid or expired' when KV state is null", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(null);
      const handler = createCallbackHandler(env);

      await expect(
        handler(
          callbackRequest(
            "https://worker.example.com/callback?code=c&state=expired"
          )
        )
      ).rejects.toThrow("Invalid or expired");
    });

    it("throws 'missing authRequest' when authRequest not in state", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue({
        codeVerifier: "cv",
      });
      const handler = createCallbackHandler(env);

      await expect(
        handler(
          callbackRequest(
            "https://worker.example.com/callback?code=c&state=s"
          )
        )
      ).rejects.toThrow("missing authRequest");
    });

    it("throws 'missing codeVerifier' when codeVerifier not in state", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue({
        authRequest: createMockAuthRequest(),
      });
      const handler = createCallbackHandler(env);

      await expect(
        handler(
          callbackRequest(
            "https://worker.example.com/callback?code=c&state=s"
          )
        )
      ).rejects.toThrow("missing codeVerifier");
    });

    it("reports a failed token exchange without Umbraco's response", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(makeStoredState());
      mockFetch.mockResolvedValue(
        new Response("invalid_grant: code expired at https://internal.example.net", {
          status: 400,
          statusText: "Bad Request",
        })
      );

      const handler = createCallbackHandler(env);

      const error = await handler(
        callbackRequest("https://worker.example.com/callback?code=c&state=s")
      ).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(handlerModule.SignInCallbackError);
      expect((error as Error).message).toBe("The sign-in could not be completed with Umbraco");
    });
  });

  describe("client auth marker", () => {
    it("marks client as authed after successful token exchange", async () => {
      const env = createMockEnv();
      mockConsumeOAuthState.mockResolvedValue(makeStoredState());
      mockFetch.mockResolvedValue(
        createJsonResponse(200, {
          access_token: "tok",
          token_type: "Bearer",
        })
      );

      const handler = createCallbackHandler(env);
      await handler(
        callbackRequest(
          "https://worker.example.com/callback?code=c&state=s"
        )
      );

      expect(mockMarkClientAuthed).toHaveBeenCalledTimes(1);
      expect(mockMarkClientAuthed).toHaveBeenCalledWith(
        env.OAUTH_KV,
        "mcp-client-1"
      );
    });
  });
});

// ============================================================================
// createLogoutCallbackHandler
// ============================================================================

describe("createLogoutCallbackHandler", () => {
  it("redirects to stored authorize URL on valid state", async () => {
    const env = createMockEnv();
    mockConsumeLogoutRedirect.mockResolvedValue(
      "https://umbraco.example.com/umbraco/management/api/v1/security/back-office/authorize?client_id=test"
    );

    const handler = createLogoutCallbackHandler(env);
    const response = await handler(
      new Request("https://worker.example.com/logout-callback?state=abc123")
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(
      "https://umbraco.example.com/umbraco/management/api/v1/security/back-office/authorize?client_id=test"
    );
    expect(mockConsumeLogoutRedirect).toHaveBeenCalledWith(env.OAUTH_KV, "abc123");
  });

  it("returns 400 when state parameter is missing", async () => {
    const env = createMockEnv();
    const handler = createLogoutCallbackHandler(env);
    const response = await handler(
      new Request("https://worker.example.com/logout-callback")
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "Missing state parameter" });
  });

  it("returns 400 when state is expired or invalid", async () => {
    const env = createMockEnv();
    mockConsumeLogoutRedirect.mockResolvedValue(null);

    const handler = createLogoutCallbackHandler(env);
    const response = await handler(
      new Request("https://worker.example.com/logout-callback?state=expired")
    );

    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "Invalid or expired logout state" });
  });
});

// ============================================================================
// Authorize Handler — URL-based site routing
// ============================================================================

describe("Authorize Handler — siteRouting (URL-based)", () => {
  const cloudSite: SiteConfig = {
    id: "my-project",
    displayName: "my-project",
    baseUrl: "https://my-project.euwest01.umbraco.io",
    oauthClientId: "mcp-cms-editor",
  };

  const siteRouting = {
    pathPrefix: "/at/:siteId",
    resolveSite: jest.fn<(siteId: string, env: HostedMcpEnv) => SiteConfig | null>(),
  };

  beforeEach(() => {
    siteRouting.resolveSite.mockReset();
    siteRouting.resolveSite.mockImplementation((siteId: string) =>
      siteId === "my-project" ? cloudSite : null
    );
  });

  // Bind the test's mock client_id to the cloud site so the per-tenant DCR
  // check (issue #100) lets the request through. createMockAuthRequest()
  // generates clientId="mcp-client-1" by default.
  function bindClientToSite(env: HostedMcpEnv, clientId: string, alias: string) {
    (env.OAUTH_KV as unknown as { get: jest.Mock<(...a: unknown[]) => Promise<unknown>> }).get
      .mockImplementation((async (key: string) =>
        key === `client:${clientId}:tenant` ? alias : null) as never
      );
  }

  describe("GET — consent screen", () => {
    it("renders consent for a valid resource → site mapping", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      mockConsentResponse.mockReturnValue(
        new Response("consent-html", { status: 200 })
      );

      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );

      expect(response.status).toBe(200);
      expect(siteRouting.resolveSite).toHaveBeenCalledWith(
        "my-project",
        env
      );

      // Consent screen receives a single-element sites list (no picker rendered).
      const consentArgs = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(consentArgs.sites).toEqual([
        {
          id: "my-project",
          displayName: "my-project",
          baseUrl: "https://my-project.euwest01.umbraco.io",
        },
      ]);
      expect(consentArgs.umbracoBaseUrl).toBe(
        "https://my-project.euwest01.umbraco.io"
      );
    });

    it("returns 400 when the OAuth resource parameter is missing", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });

      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest()
      );

      expect(response.status).toBe(400);
      expect(siteRouting.resolveSite).not.toHaveBeenCalled();
    });

    it("returns 404 when resolveSite returns null (unknown project)", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });

      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/unknown/",
        })
      );

      expect(response.status).toBe(404);
      const body = (await response.json()) as { error_description: string };
      expect(body.error_description).toContain("unknown");
    });

    it("returns 502 when resolveSite throws (upstream error)", async () => {
      const env = createMockEnv({ TENANT_HASH_KEY: "k".repeat(32) });
      siteRouting.resolveSite.mockImplementation(() => {
        throw new Error("DNS lookup failed");
      });
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const consoleSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );

      expect(response.status).toBe(502);
      expect(consoleSpy).toHaveBeenCalled();
      expect(String(consoleSpy.mock.calls[0][0])).toMatch(/site=[0-9a-f]{12}/);
      expect(String(consoleSpy.mock.calls[0][0])).not.toContain("my-project");
      consoleSpy.mockRestore();
    });
  });

  describe("POST — approve", () => {
    it("uses resolved site's baseUrl + clientId in the Umbraco redirect", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });

      const response = await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );

      const location = new URL(response.headers.get("Location")!);
      expect(location.origin).toBe("https://my-project.euwest01.umbraco.io");
      expect(location.searchParams.get("client_id")).toBe("mcp-cms-editor");
      expect(location.searchParams.get("redirect_uri")).toBe(
        "https://worker.example.com/callback/my-project"
      );
    });

    it("stores siteId in consentChoices for downstream per-request lookup", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });

      await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );

      const stateCall = mockStoreOAuthState.mock.calls[0] as [
        unknown,
        string,
        Record<string, unknown>,
      ];
      const data = stateCall[2];
      const choices = data.consentChoices as ConsentChoices;
      expect(choices.siteId).toBe("my-project");
    });

    it("returns 400 when resource is missing on POST", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });

      const response = await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest()
      );

      expect(response.status).toBe(400);
      expect(mockStoreOAuthState).not.toHaveBeenCalled();
    });

    it("returns 404 when the resolved site is unknown on POST", async () => {
      const env = createMockEnv();
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });

      const response = await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/unknown/",
        })
      );

      expect(response.status).toBe(404);
      expect(mockStoreOAuthState).not.toHaveBeenCalled();
    });
  });

  describe("POST — approve with callbackId (Cloud region-qualified siteId)", () => {
    const regionSite: SiteConfig = {
      id: "my-project.uksouth01",
      callbackId: "my-project",
      displayName: "my-project.uksouth01",
      baseUrl: "https://my-project.uksouth01.umbraco.io",
      oauthClientId: "mcp-cms-editor",
    };

    const regionSiteRouting = {
      pathPrefix: "/at/:siteId",
      resolveSite: jest.fn<(siteId: string, env: HostedMcpEnv) => SiteConfig | null>(),
    };

    beforeEach(() => {
      regionSiteRouting.resolveSite.mockReset();
      regionSiteRouting.resolveSite.mockImplementation((siteId: string) =>
        siteId === "my-project.uksouth01" ? regionSite : null
      );
    });

    it("uses callbackId, not the region-qualified id, in the redirect_uri sent to Umbraco", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project.uksouth01");
      const handler = createAuthorizeHandler(env, {
        siteRouting: regionSiteRouting,
      });

      const response = await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project.uksouth01/",
        })
      );

      const location = new URL(response.headers.get("Location")!);
      expect(location.searchParams.get("redirect_uri")).toBe(
        "https://worker.example.com/callback/my-project"
      );
    });

    it("stores both siteId (full) and callbackId (bare) in consentChoices", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project.uksouth01");
      const handler = createAuthorizeHandler(env, {
        siteRouting: regionSiteRouting,
      });

      await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project.uksouth01/",
        })
      );

      const stateCall = mockStoreOAuthState.mock.calls[0] as [
        unknown,
        string,
        Record<string, unknown>,
      ];
      const choices = stateCall[2].consentChoices as ConsentChoices;
      expect(choices.siteId).toBe("my-project.uksouth01");
      expect(choices.callbackId).toBe("my-project");
    });
  });

  // --------------------------------------------------------------------------
  // Confused-deputy defence (issue #100)
  // --------------------------------------------------------------------------
  describe("confused-deputy defence at root /authorize", () => {
    it("rejects 400 invalid_client when client is registered for a different tenant", async () => {
      const env = createMockEnv();
      // mcp-client-1 registered for "other-tenant" — attempting to authorize
      // for "my-project" via root /authorize?resource=…/at/my-project.
      (env.OAUTH_KV as unknown as { get: jest.Mock<(...a: unknown[]) => Promise<unknown>> }).get
        .mockImplementation((async (key: string) =>
          key === "client:mcp-client-1:tenant" ? "other-tenant" : null) as never
        );

      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("rejects a resource for the right tenant on another origin", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");

      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://other.example.com/at/my-project/",
        })
      );

      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toBe("invalid_client");
      expect(mockConsentResponse).not.toHaveBeenCalled();
    });

    it("rejects 400 invalid_client when client has no tenant binding at all", async () => {
      const env = createMockEnv();
      // KV.get returns null for everything (no binding ever written)
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("allows root /authorize when client tenant matches resource tenant (RFC-8707 path preserved)", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      mockConsentResponse.mockReturnValue(
        new Response("consent-html", { status: 200 })
      );
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );
      expect(response.status).toBe(200);
    });

    it("rejects 400 invalid_client when resource is multi-valued and includes a tenant the client is not registered for", async () => {
      // Defence-in-depth at the root /authorize handler. Even if an attacker
      // bypassed the dispatcher (e.g. via a deliberate downgrade to root),
      // a multi-resource attack with a foreign alias must fail closed here.
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: [
            "https://worker.example.com/at/my-project",
            "https://worker.example.com/at/foreign-tenant",
          ],
        })
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("rejects 400 invalid_client when one resource entry has no extractable alias (audience-broadening attack)", async () => {
      // resource=[/at/my-project, /at] — second entry has no alias segment.
      // Without fail-closed handling, OAuthProvider's audience matcher would
      // accept the token at any /at/<X>/mcp via path-prefix match.
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: [
            "https://worker.example.com/at/my-project",
            "https://worker.example.com/at",
          ],
        })
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("rejects 400 invalid_client when one resource entry is the bare origin (root audience over-broadening)", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: [
            "https://worker.example.com/at/my-project",
            "https://worker.example.com",
          ],
        })
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("rejects 400 invalid_client when a resource entry points at a foreign origin", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: [
            "https://worker.example.com/at/my-project",
            "https://attacker.evil/anything",
          ],
        })
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("rejects 400 invalid_client when a resource entry is a non-URL garbage string", async () => {
      const env = createMockEnv();
      bindClientToSite(env, "mcp-client-1", "my-project");
      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest({
          resource: ["https://worker.example.com/at/my-project", "garbage"],
        })
      );
      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });

    it("rejects 400 invalid_client on POST consent submission with cross-tenant client", async () => {
      const env = createMockEnv();
      (env.OAUTH_KV as unknown as { get: jest.Mock<(...a: unknown[]) => Promise<unknown>> }).get
        .mockImplementation((async (key: string) => {
          if (key === "client:mcp-client-1:tenant") return "other-tenant";
          // Honour consent state lookup the existing test infrastructure relies on
          return null;
        }) as never);
      mockConsumeOAuthState.mockImplementation((async () => ({
        clientId: "mcp-client-1",
        requestDigest: lastRequestDigest,
      })) as never);

      const handler = createAuthorizeHandler(env, { siteRouting: siteRouting });
      const response = await handler(
        new Request("https://worker.example.com/authorize", {
          method: "POST",
          headers: { Cookie: consentCookie() },
          body: createApproveFormBody(),
        }),
        createMockAuthRequest({
          resource: "https://worker.example.com/at/my-project/",
        })
      );

      expect(response.status).toBe(400);
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("invalid_client");
    });
  });
});

// ============================================================================
// Browser-bound consent and callback
// ============================================================================

describe("browser-bound authorization flow", () => {
  function consentPost(
    form: FormData,
    headers: Record<string, string> = { Cookie: consentCookie() }
  ): Request {
    return new Request("https://worker.example.com/authorize", {
      method: "POST",
      headers,
      body: form,
    });
  }

  function setCookies(response: Response): string[] {
    return response.headers.getSetCookie();
  }

  describe("consent screen (GET)", () => {
    it("sets a __Host- consent cookie holding the consent state shown in the form", async () => {
      const handler = createAuthorizeHandler(createMockEnv());
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest()
      );

      const opts = mockConsentResponse.mock.calls[0][0] as { state: string };
      const cookies = setCookies(response);
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toBe(
        `${flowCookieName("consent", opts.state)}=${opts.state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`
      );
    });

    it("keeps the consent screen's own security headers", async () => {
      mockConsentResponse.mockReturnValue(
        new Response("<html></html>", {
          headers: { "Content-Type": "text/html", "X-Frame-Options": "DENY" },
        })
      );
      const handler = createAuthorizeHandler(createMockEnv());
      const response = await handler(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest()
      );
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    });

    it("passes the client's registered name and its client_id to the consent screen", async () => {
      const lookupClient = jest.fn<(id: string) => Promise<unknown>>().mockResolvedValue({
        clientId: "mcp-client-1",
        clientName: "  Claude  ",
      });
      const env = createMockEnv({ OAUTH_PROVIDER: { lookupClient } as unknown as HostedMcpEnv["OAUTH_PROVIDER"] });
      const handler = createAuthorizeHandler(env);
      await handler(new Request("https://worker.example.com/authorize"), createMockAuthRequest());

      expect(lookupClient).toHaveBeenCalledWith("mcp-client-1");
      const opts = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(opts.clientName).toBe("Claude");
      expect(opts.clientId).toBe("mcp-client-1");
    });

    it("leaves clientName undefined when the client registered without a name", async () => {
      const lookupClient = jest.fn<(id: string) => Promise<unknown>>().mockResolvedValue({
        clientId: "mcp-client-1",
      });
      const env = createMockEnv({ OAUTH_PROVIDER: { lookupClient } as unknown as HostedMcpEnv["OAUTH_PROVIDER"] });
      await createAuthorizeHandler(env)(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest()
      );
      const opts = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(opts.clientName).toBeUndefined();
    });

    it("still renders the consent screen when the client lookup fails", async () => {
      const lookupClient = jest
        .fn<(id: string) => Promise<unknown>>()
        .mockRejectedValue(new Error("kv down"));
      const env = createMockEnv({ OAUTH_PROVIDER: { lookupClient } as unknown as HostedMcpEnv["OAUTH_PROVIDER"] });
      const response = await createAuthorizeHandler(env)(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest()
      );
      expect(response.status).toBe(200);
      const opts = mockConsentResponse.mock.calls[0][0] as Record<string, unknown>;
      expect(opts.clientName).toBeUndefined();
    });
  });

  describe("consent submission (POST)", () => {
    it.each(["approve", "deny", "reauth"])(
      "rejects %s with 403 when the browser has no consent cookie",
      async (action) => {
        const form = createApproveFormBody({ action });
        const response = await createAuthorizeHandler(createMockEnv())(
          consentPost(form, {}),
          createMockAuthRequest()
        );

        expect(response.status).toBe(403);
        expect(mockConsumeOAuthState).not.toHaveBeenCalled();
        expect(mockStoreOAuthState).not.toHaveBeenCalled();
        expect(response.headers.get("Location")).toBeNull();
      }
    );

    it("rejects with 403 when the consent cookie holds a different state", async () => {
      const otherState = "test-consent-state-other";
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody(), {
          Cookie: `${flowCookieName("consent", TEST_CONSENT_STATE)}=${otherState}`,
        }),
        createMockAuthRequest()
      );
      expect(response.status).toBe(403);
      expect(mockConsumeOAuthState).not.toHaveBeenCalled();
    });

    it("rejects an approval for a different request than the consent screen showed", async () => {
      const handler = handlerModule.createAuthorizeHandler(createMockEnv());
      // The screen was rendered for one redirect URI...
      const shown = await authRequestDigest(createMockAuthRequest());
      mockConsumeOAuthState.mockResolvedValue({ clientId: "mcp-client-1", requestDigest: shown });

      // ...and the approval arrives for another, from the same client.
      const response = await handler(
        consentPost(createApproveFormBody(), { Cookie: consentCookie() }),
        createMockAuthRequest({ redirectUri: "https://client.example.com/other-callback" })
      );

      expect(response.status).toBe(403);
      expect(mockStoreOAuthState).not.toHaveBeenCalled();
      expect(response.headers.get("Location")).toBeNull();
    });

    it("rejects a consent state stored without a request digest", async () => {
      const handler = handlerModule.createAuthorizeHandler(createMockEnv());
      mockConsumeOAuthState.mockResolvedValue({ clientId: "mcp-client-1" });

      const response = await handler(
        consentPost(createApproveFormBody(), { Cookie: consentCookie() }),
        createMockAuthRequest()
      );

      expect(response.status).toBe(403);
      expect(mockStoreOAuthState).not.toHaveBeenCalled();
    });

    it("clears the consent cookie when rejecting", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody(), {}),
        createMockAuthRequest()
      );
      expect(setCookies(response)).toContain(
        `${flowCookieName("consent", TEST_CONSENT_STATE)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`
      );
    });

    it("rejects a cross-site submission even when the browser holds the cookie", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody(), {
          Cookie: consentCookie(),
          "Sec-Fetch-Site": "cross-site",
        }),
        createMockAuthRequest()
      );
      expect(response.status).toBe(403);
      expect(mockConsumeOAuthState).not.toHaveBeenCalled();
    });

    it("rejects a submission from a foreign Origin when Sec-Fetch-Site is absent", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody(), {
          Cookie: consentCookie(),
          Origin: "https://evil.example",
        }),
        createMockAuthRequest()
      );
      expect(response.status).toBe(403);
    });

    it("accepts a same-origin submission carrying the matching cookie", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody(), {
          Cookie: consentCookie(),
          "Sec-Fetch-Site": "same-origin",
          Origin: "https://worker.example.com",
        }),
        createMockAuthRequest()
      );
      expect(response.status).toBe(302);
    });

    it("on approve, sets the state cookie for the Umbraco state and clears the consent cookie", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody()),
        createMockAuthRequest()
      );

      const umbracoState = new URL(response.headers.get("Location")!).searchParams.get("state")!;
      const cookies = setCookies(response);
      expect(cookies).toContain(
        `${flowCookieName("state", umbracoState)}=${umbracoState}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`
      );
      expect(cookies).toContain(
        `${flowCookieName("consent", TEST_CONSENT_STATE)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`
      );
    });

    it("on reauth, sets the state cookie for the state carried through sign-out", async () => {
      const form = createApproveFormBody({ action: "reauth" });
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(form),
        createMockAuthRequest()
      );

      const signoutState = new URL(response.headers.get("Location")!).searchParams.get("state")!;
      expect(setCookies(response)).toContain(
        `${flowCookieName("state", signoutState)}=${signoutState}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`
      );
    });

    it("on deny, does not set a state cookie", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody({ action: "deny" })),
        createMockAuthRequest()
      );
      expect(response.status).toBe(302);
      expect(setCookies(response).some((c) => c.startsWith("__Host-mcp_state_"))).toBe(false);
    });

    it("lets two consent screens in the same browser each be approved", async () => {
      const second = "second-consent-state-token";
      const cookieHeader = `${consentCookie()}; ${consentCookie(second)}`;
      const handler = createAuthorizeHandler(createMockEnv());

      const first = await handler(
        consentPost(createApproveFormBody(), { Cookie: cookieHeader }),
        createMockAuthRequest()
      );
      const form = createApproveFormBody();
      form.set("state", second);
      const other = await handler(consentPost(form, { Cookie: cookieHeader }), createMockAuthRequest());

      expect(first.status).toBe(302);
      expect(other.status).toBe(302);
    });
  });

  describe("required authorization parameters", () => {
    it.each([
      ["client_id", { clientId: "" }],
      ["redirect_uri", { redirectUri: "" }],
    ])("rejects a request without %s before showing consent", async (_name, override) => {
      const response = await createAuthorizeHandler(createMockEnv())(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest(override)
      );
      expect(response.status).toBe(400);
      expect(mockConsentResponse).not.toHaveBeenCalled();
      expect(mockStoreOAuthState).not.toHaveBeenCalled();
    });

    it.each([
      ["no code_challenge", { codeChallenge: undefined }],
      ["plain method", { codeChallengeMethod: "plain" }],
      ["no method", { codeChallengeMethod: undefined }],
    ])("rejects a request with %s before showing consent", async (_name, override) => {
      const response = await createAuthorizeHandler(createMockEnv())(
        new Request("https://worker.example.com/authorize"),
        createMockAuthRequest(override)
      );
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("S256");
      expect(mockConsentResponse).not.toHaveBeenCalled();
    });

    it("rejects a consent submission without redirect_uri", async () => {
      const response = await createAuthorizeHandler(createMockEnv())(
        consentPost(createApproveFormBody()),
        createMockAuthRequest({ redirectUri: "" })
      );
      expect(response.status).toBe(400);
      expect(mockConsumeOAuthState).not.toHaveBeenCalled();
    });
  });

  describe("callback", () => {
    const storedState = () => ({
      authRequest: createMockAuthRequest(),
      codeVerifier: "verifier",
      siteClientId: "test-client-id",
      siteBaseUrl: "https://umbraco.example.com",
      callbackPath: "/callback",
    });

    it("rejects a callback without the state cookie before touching state or tokens", async () => {
      mockConsumeOAuthState.mockResolvedValue(storedState());
      const handler = createCallbackHandler(createMockEnv());

      await expect(
        handler(new Request("https://worker.example.com/callback?code=c&state=s"))
      ).rejects.toThrow(FlowBindingError);

      expect(mockConsumeOAuthState).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockStoreUmbracoToken).not.toHaveBeenCalled();
    });

    it("rejects a callback whose state cookie holds a different value", async () => {
      mockConsumeOAuthState.mockResolvedValue(storedState());
      const request = new Request("https://worker.example.com/callback?code=c&state=state-one", {
        headers: { Cookie: `${flowCookieName("state", "state-one")}=state-two` },
      });

      await expect(createCallbackHandler(createMockEnv())(request)).rejects.toThrow(
        FlowBindingError
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects a callback when only the consent cookie is present", async () => {
      const request = new Request("https://worker.example.com/callback?code=c&state=state-one", {
        headers: { Cookie: `${flowCookieName("consent", "state-one")}=state-one` },
      });
      await expect(createCallbackHandler(createMockEnv())(request)).rejects.toThrow(
        FlowBindingError
      );
    });

    it("completes when the browser carries the matching state cookie", async () => {
      mockConsumeOAuthState.mockResolvedValue(storedState());
      mockFetch.mockResolvedValue(
        createJsonResponse(200, { access_token: "a", token_type: "Bearer", expires_in: 3600 })
      );

      const result = await createCallbackHandler(createMockEnv())(
        callbackRequest("https://worker.example.com/callback?code=c&state=state-one")
      );
      expect(result.authRequest.clientId).toBe("mcp-client-1");
    });
  });
});
