/**
 * Site router — handles URL-based site routing for hosted MCP servers.
 *
 * Wraps a fetch handler so that requests matching the configured `pathPrefix`
 * (e.g. `/at/{alias}/`) are validated via `resolveSite` and rewritten to the
 * single MCP endpoint path before being delegated to the wrapped handler.
 *
 * All other requests pass through unchanged.
 */

import type { HostedMcpEnv } from "../types/env.js";
import type { SiteConfig, SiteRoutingConfig } from "../types/multi-site.js";
import type { AuthProps } from "../types/auth.js";
import { buildPrefixRegex, extractSiteIdFromPath } from "./path-prefix.js";
import { getStoredUmbracoToken } from "../auth/token-storage.js";
import { isRouterHost } from "../auth/login-store.js";
import { constantTimeEqual } from "../crypto/constant-time.js";
import { resourceMetadataUrlFor } from "../server/resource-metadata.js";
import { hashWithKey, siteRef } from "../telemetry/request-telemetry.js";

export interface SiteRouterOptions {
  /**
   * Path the prefix should be rewritten to before delegating to `inner`
   * (e.g. "/mcp"). Leave undefined when `inner` is OAuthProvider configured
   * with resource indicators — its audience check needs to see the original
   * `/<pathPrefix>/<siteId>` URL.
   */
  rewriteTo?: string;
}

export type FetchHandler = (
  request: Request,
  env: HostedMcpEnv,
  ctx: ExecutionContext
) => Promise<Response>;

export interface SiteRouterResult {
  /** Wrapped fetch handler that validates the site and (optionally) rewrites. */
  fetch: FetchHandler;
  /** Compiled prefix regex, exposed so the worker entry can probe it cheaply. */
  prefixRegex: RegExp;
}

/**
 * Wrap a fetch handler so requests matching `config.pathPrefix` are validated
 * via `config.resolveSite` (404 on null, 502 on throw) and either passed
 * through or rewritten to `options.rewriteTo`.
 */
export function createSiteRouter(
  config: SiteRoutingConfig,
  options: SiteRouterOptions,
  inner: FetchHandler
): SiteRouterResult {
  const prefixRegex = buildPrefixRegex(config.pathPrefix);

  const fetch: FetchHandler = async (request, env, ctx) => {
    const url = new URL(request.url);
    const siteId = extractSiteIdFromPath(url.pathname, prefixRegex);

    if (!siteId) {
      return inner(request, env, ctx);
    }

    let site: SiteConfig | null;
    try {
      site = await config.resolveSite(siteId, env);
    } catch (err) {
      console.error(`siteRouting.resolveSite threw for site=${await siteRef(siteId, env)}:`, err);
      return jsonResponse(
        { error: "Bad gateway", siteId, message: "Failed to resolve site" },
        502
      );
    }

    if (!site) {
      if (config.renderNotFound) {
        return config.renderNotFound(siteId, request);
      }
      return jsonResponse({ error: `Unknown site: ${siteId}` }, 404);
    }

    if (!options.rewriteTo) {
      return inner(request, env, ctx);
    }

    const rewrittenUrl = new URL(request.url);
    rewrittenUrl.pathname = options.rewriteTo;
    const rewrittenRequest = new Request(rewrittenUrl.toString(), request);
    return inner(rewrittenRequest, env, ctx);
  };

  return { fetch, prefixRegex };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export interface SiteRoutingApiHandlerOptions {
  /** External path prefix MCP clients connect via (e.g. "/at/"). */
  externalPrefix?: string;
  /** Internal path the wrapped McpAgent serves at (e.g. "/mcp"). */
  internalPath?: string;
}

/**
 * Wrap a `McpAgent.serve(path)` handler so site-routed URLs (`/at/<alias>/*`)
 * get rewritten to the McpAgent's internal path *after* OAuthProvider's
 * audience check has run on the original URL. Use as the OAuthProvider's
 * `apiHandler` when `apiRoute` includes the site-routing prefix.
 *
 * Binds each MCP session to the sign-in that started it: the session id the
 * client holds only works with that sign-in's access token (see "Session
 * binding" below), and any other request for the session gets `404 Session
 * not found`.
 *
 * Also checks, on every authenticated request, that the login's inner Umbraco
 * token entry still exists in KV. The outer grant (issued by OAuthProvider)
 * outlives Umbraco's refresh token, and the Durable Object deletes the inner
 * entry once Umbraco definitively rejects it. When it's gone, the outer grant
 * is revoked and the request gets a `401 invalid_token`, which MCP clients
 * answer by signing in again (#371). The Durable Object can't send that 401
 * itself (it is reached over a WebSocket upgrade), so it deletes the entry
 * on any definitive refresh rejection (`expired`, `misconfigured`,
 * `request_rejected`) and fails its start (`UmbracoSignInUnavailableError`).
 * That failure reaches this wrapper as a thrown error or a 5xx, so the check
 * runs again then, and the same request gets the 401 rather than the error.
 * A streamable-HTTP `initialize` POST (a POST with no `mcp-session-id`) is the
 * exception: partyserver catches the failed start and closes the socket, so
 * `McpAgent.serve()` answers `200 text/event-stream` around a stream that ends
 * with no bytes. So the wrapper reads a 200 to such a request up to its first
 * non-empty chunk. A stream that carries data is passed on byte for byte
 * (its session id sealed as usual), with no extra KV read. A stream that ends empty means the session didn't start:
 * the check runs again, and the request gets the 401 if the entry is gone
 * (#526). Otherwise (Umbraco unreachable, the site no longer resolving, a
 * Management API blocked by a WAF, or a KV read that throws) it gets a `502`
 * JSON-RPC error straight away rather than an empty 200 the client would wait
 * 60 s on (#565). The Worker can't learn the real cause, so the message is
 * generic; the Durable Object logs the real error.
 * A thrown error or 5xx for any other reason passes through unchanged.
 *
 * The second check relies on the Durable Object's delete being visible to
 * this Worker's KV read. KV only promises that in the location where the
 * write was made. A new session's Durable Object is normally created near the
 * Worker that started it, but where it isn't, the request gets the error (for
 * an `initialize`, the `502`) and the next request gets the 401.
 */
export function createSiteRoutingApiHandler(
  baseHandler: { fetch: FetchHandler },
  options: SiteRoutingApiHandlerOptions = {}
): { fetch: FetchHandler } {
  const externalPrefix = options.externalPrefix ?? "/at/";
  const internalPath = options.internalPath ?? "/mcp";
  return {
    async fetch(request, env, ctx) {
      // Tell the MCP session which login store this request's login is in.
      markRouterRequest(request, env, ctx);

      // Before the rewrite: the 401's `resource_metadata` must be built from
      // the URL OAuthProvider saw, exactly as on its own 401s.
      const original = request;
      const expired = await rejectIfUmbracoSignInGone(original, env, ctx);
      if (expired) return expired;

      // An MCP session only accepts the sign-in that started it.
      const session = await openSessionForSignIn(request, ctx);
      if (session.rejected) return session.rejected;
      request = session.request;

      const url = new URL(request.url);
      if (url.pathname.startsWith(externalPrefix)) {
        url.pathname = internalPath;
        request = new Request(url.toString(), request);
      }
      // A session whose Umbraco refresh is rejected during this request
      // deletes the inner entry and fails its start (`UmbracoSignInUnavailableError`).
      // That reaches us as a thrown error or a 5xx, except for an `initialize`
      // POST: partyserver turns any failed start into a closed socket, so
      // `McpAgent.serve()` answers a 200 with an empty stream. Without a second
      // check the client would get that error (or hang), and only its next
      // request the 401 that sends it back to sign-in. So check again on the
      // failure path, and when a 200 that starts a session ends with no bytes
      // (see `peekFirstChunk`). `original` still carries the client's (sealed)
      // session id, so a request that names a session never counts as a start.
      const startsSession = original.method === "POST" && !original.headers.has(SESSION_HEADER);
      let response: Response;
      try {
        response = await baseHandler.fetch(request, env, ctx);
      } catch (error) {
        const gone = await rejectIfUmbracoSignInGone(original, env, ctx);
        if (gone) return gone;
        throw error;
      }
      if (response.status >= 500) {
        const gone = await rejectIfUmbracoSignInGone(original, env, ctx);
        if (gone) {
          await response.body?.cancel();
          return gone;
        }
      }
      if (startsSession && response.status === 200) {
        const peeked = await peekFirstChunk(response);
        if (!peeked.response) {
          const gone = await rejectIfUmbracoSignInGone(original, env, ctx);
          if (gone) return gone;
          // Never the raw token key nor the bearer token (see `loginRef`).
          const login = session.tokenKey ? await loginRef(session.tokenKey, env) : "<none>";
          // A read that failed (rather than ended) is the only cause the Worker sees; keep
          // its error name in the one warn line, never its message (it isn't ours to log).
          const readError =
            "readError" in peeked ? ` read_error=${errorName(peeked.readError)}` : "";
          console.warn(
            `[mcp-hosted] MCP session start ended with an empty stream; returning 502 login=${login}${readError}`
          );
          // Built fresh, before sealing: no `mcp-session-id` for a session that never started.
          return sessionStartFailed();
        }
        response = peeked.response;
      }
      return sealSessionForSignIn(response, session.tokenKey, session.sealed);
    },
  };
}

const SESSION_START_FAILED_MESSAGE =
  "The MCP session couldn't start. Try again; if it keeps failing, reconnect and check that the Umbraco site is reachable.";

/** The `502` for an `initialize` whose session ended without a byte. No `Retry-After`: nothing says when. */
function sessionStartFailed(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: SESSION_START_FAILED_MESSAGE }, id: null }),
    { status: 502, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Reads `response`'s body up to its first non-empty chunk. Returns
 * `{ response: null }` when the body ends (or its read fails, with the error as
 * `readError`) before any byte, or is `null`; zero-length chunks are skipped.
 * Otherwise returns `{ response }`, a response with the same status and
 * headers whose body is that chunk followed by the rest of the original
 * stream. Cancelling the returned body cancels the original, so a client that
 * disconnects doesn't leave the session's writer and socket open.
 */
type PeekResult = { response: Response } | { response: null; readError?: unknown };

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

async function peekFirstChunk(response: Response): Promise<PeekResult> {
  if (!response.body) return { response: null };
  const reader = response.body.getReader();
  let first: Uint8Array | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { response: null };
      if (value && value.byteLength > 0) {
        first = value;
        break;
      }
    }
  } catch (readError) {
    return { response: null, readError };
  }

  const firstChunk = first;
  let sentFirst = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(firstChunk);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return {
    response: new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  };
}

/**
 * Sets `props.viaRouter` from the request's host, so the MCP session (which
 * only sees its own bindings) uses the same login store as this request (see
 * `auth/login-store.ts`). Always overwritten, never taken from the grant.
 * Runs before the `/at/<alias>/` rewrite, which keeps the host anyway.
 */
function markRouterRequest(request: Request, env: HostedMcpEnv, ctx: ExecutionContext): void {
  const holder = ctx as { props?: unknown };
  if (!holder.props || typeof holder.props !== "object") return;
  holder.props = { ...(holder.props as Record<string, unknown>), viaRouter: isRouterHost(request, env) };
}

// ============================================================================
// Session binding
// ============================================================================
//
// McpAgent finds a session's Durable Object by the `Mcp-Session-Id` header
// alone, and the session's MCP server is built once, for the sign-in that
// started it. Without a check here, any authenticated caller who learned
// another session's id (it is not a secret: it appears in traces and client
// logs) could send requests into that session and have them run as its user.
//
// So the id the client holds is `<session id>.<tag>`, where the tag is an
// HMAC of the session id keyed by the sign-in's token key. That key exists
// only inside the grant's encrypted props, so only requests carrying that
// sign-in's access token produce the same tag. The Durable Object still sees
// the bare session id. Nothing is stored, so there is no consistency window.

const SESSION_HEADER = "mcp-session-id";
const SESSION_TAG_SEPARATOR = ".";

function sessionTag(tokenKey: string, sessionId: string): Promise<string> {
  return hashWithKey(`mcp-session:${sessionId}`, tokenKey);
}

function sessionNotFound(): Response {
  // 404 is what tells an MCP client to start a new session.
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }),
    { status: 404, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Checks the request's session id against the caller's sign-in and swaps it
 * for the bare id the Durable Object knows. A request with no session id
 * (initialize) passes through. A request that names a session but carries no
 * sign-in to check it against is refused: a session is never reachable
 * without the sign-in that started it.
 */
async function openSessionForSignIn(
  request: Request,
  ctx: ExecutionContext
): Promise<{ request: Request; tokenKey?: string; sealed?: SealedSession; rejected?: Response }> {
  const props = (ctx as { props?: unknown }).props as Partial<AuthProps> | undefined;
  const tokenKey =
    typeof props?.umbracoTokenKey === "string" && props.umbracoTokenKey.length > 0
      ? props.umbracoTokenKey
      : undefined;

  const presented = request.headers.get(SESSION_HEADER);
  if (presented === null) return { request, tokenKey };
  if (!tokenKey) return { request, rejected: sessionNotFound() };

  const split = presented.lastIndexOf(SESSION_TAG_SEPARATOR);
  const sessionId = split > 0 ? presented.slice(0, split) : "";
  const tag = split > 0 ? presented.slice(split + 1) : "";
  if (!sessionId || !tag || !constantTimeEqual(tag, await sessionTag(tokenKey, sessionId))) {
    return { request, tokenKey, rejected: sessionNotFound() };
  }

  const headers = new Headers(request.headers);
  headers.set(SESSION_HEADER, sessionId);
  return {
    request: new Request(request, { headers }),
    tokenKey,
    sealed: { sessionId, value: presented },
  };
}

/** A session id that was verified for this sign-in, and the value the client holds for it. */
interface SealedSession {
  sessionId: string;
  value: string;
}

/**
 * Replaces the bare session id on a response with the one bound to this
 * sign-in. `verified` is the id this request already proved, so its value is
 * reused; only a newly started session needs a tag computed.
 */
async function sealSessionForSignIn(
  response: Response,
  tokenKey: string | undefined,
  verified?: SealedSession
): Promise<Response> {
  const sessionId = response.headers.get(SESSION_HEADER);
  if (!tokenKey || !sessionId) return response;

  const headers = new Headers(response.headers);
  headers.set(
    SESSION_HEADER,
    verified?.sessionId === sessionId
      ? verified.value
      : `${sessionId}${SESSION_TAG_SEPARATOR}${await sessionTag(tokenKey, sessionId)}`
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Returns a `401 invalid_token` (after revoking the outer grant) when this
 * authenticated request's inner Umbraco token entry is missing from KV, or
 * `null` to let the request through.
 *
 * Fails open on anything that isn't a definite "entry is gone": no token key
 * in `ctx.props` (nothing to check) or a KV read that throws (an outage must
 * not sign every user out).
 */
async function rejectIfUmbracoSignInGone(
  request: Request,
  env: HostedMcpEnv,
  ctx: ExecutionContext
): Promise<Response | null> {
  const props = (ctx as { props?: unknown }).props as Partial<AuthProps> | undefined;
  const tokenKey = props?.umbracoTokenKey;
  if (typeof tokenKey !== "string" || tokenKey.length === 0) return null;

  try {
    if (await getStoredUmbracoToken(env.OAUTH_KV, tokenKey)) return null;
  } catch (err) {
    console.error("[mcp-hosted] failed to read Umbraco token entry; letting the request through:", err);
    return null;
  }

  // OAuthProvider's access tokens are `{userId}:{grantId}:{secret}`. Parsed
  // defensively: whatever the header holds, the client still gets the 401.
  const grant = parseOuterAccessToken(request.headers.get("Authorization"));
  // Never the raw token key (it's the KV lookup key for that login's Umbraco
  // tokens) nor the bearer token: a keyed hash prefix when a hash key is set.
  console.warn(
    `[mcp-hosted] Umbraco sign-in gone; revoking outer grant and returning 401 login=${await loginRef(tokenKey, env)} grant_parsed=${grant !== null}`
  );
  if (grant) {
    try {
      await env.OAUTH_PROVIDER.revokeGrant(grant.grantId, grant.userId);
    } catch (err) {
      console.error("[mcp-hosted] failed to revoke outer grant for expired Umbraco sign-in:", err);
    }
  }

  const description = "Umbraco sign-in expired";
  return new Response(
    JSON.stringify({ error: "invalid_token", error_description: description }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer realm="OAuth", resource_metadata="${resourceMetadataUrlFor(request.url)}", error="invalid_token", error_description="${description}"`,
      },
    }
  );
}

/**
 * A log-safe reference to a login: the first 12 hex chars of the same keyed
 * hash `resolveRequestTelemetry` exports as `login_session`, or `<unhashed>`
 * when no hash key is configured (or hashing fails).
 */
async function loginRef(tokenKey: string, env: HostedMcpEnv): Promise<string> {
  const key = env.LOGIN_SESSION_HASH_KEY || env.TENANT_HASH_KEY;
  if (!key) return "<unhashed>";
  try {
    return (await hashWithKey(tokenKey, key)).slice(0, 12);
  } catch (err) {
    console.warn("[mcp-hosted] failed to hash login reference for logging:", err);
    return "<unhashed>";
  }
}

/** Splits an OAuthProvider bearer token into its user and grant ids, or `null`. */
function parseOuterAccessToken(
  authorization: string | null
): { userId: string; grantId: string } | null {
  if (!authorization?.startsWith("Bearer ")) return null;
  const parts = authorization.slice("Bearer ".length).split(":");
  if (parts.length !== 3) return null;
  const [userId, grantId, secret] = parts;
  if (!userId || !grantId || !secret) return null;
  return { userId, grantId };
}
