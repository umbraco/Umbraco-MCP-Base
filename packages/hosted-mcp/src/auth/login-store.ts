/**
 * Login store selection for Workers that also sit behind a router.
 *
 * A router Worker gives one address to several MCP Workers (for example one
 * per Umbraco major). The router and every Worker behind it read the same
 * logins, so they share one KV namespace: `OAUTH_KV_SHARED`. While a Worker
 * still has its own direct address, logins made there stay in the Worker's
 * own `OAUTH_KV`.
 *
 * A login only works on the address it was issued for (its access token's
 * audience is pinned to that origin), so the request's host picks the store.
 * There is no "try one, then the other" lookup and nothing is copied between
 * stores.
 *
 * Both halves of a request must agree on the store:
 * - The Worker side (`createWorkerExport`) swaps `env.OAUTH_KV` before
 *   OAuthProvider runs, which covers token checks, sign-in, `/token` and
 *   discovery.
 * - The MCP session (Durable Object) only sees its own bindings, so
 *   `createSiteRoutingApiHandler` marks the request's props with `viaRouter`,
 *   and `createPerRequestServer` swaps the store the same way. Umbraco token
 *   refreshes inside the session then read and write the store the login
 *   lives in. `registerChainedTools` registers nothing for such a session.
 */

import type { HostedMcpEnv } from "../types/env.js";
import type { AuthProps } from "../types/auth.js";

/** Lower-cased `host[:port]` entries of `ROUTER_HOSTS`. */
function routerHosts(env: HostedMcpEnv): string[] {
  return (env.ROUTER_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Whether the request arrived on one of the router hostnames in
 * `env.ROUTER_HOSTS`. Matches `URL.host` exactly (host plus any port).
 *
 * The host comes from `request.url`, which Cloudflare sets from the hostname
 * the request was routed by. A router forwards the original request over a
 * service binding, so its host is the router's.
 */
export function isRouterHost(request: Request, env: HostedMcpEnv): boolean {
  const hosts = routerHosts(env);
  if (hosts.length === 0) return false;
  return hosts.includes(new URL(request.url).host.toLowerCase());
}

/**
 * Thrown when a request needs the router's login store but the Worker has no
 * `OAUTH_KV_SHARED` binding. Falling back to the Worker's own store would put
 * router logins where the router and the other Workers can't read them, so
 * the request fails instead.
 */
export class RouterLoginStoreUnboundError extends Error {
  constructor() {
    super(
      "ROUTER_HOSTS matched this request, but the Worker has no OAUTH_KV_SHARED binding. " +
        "Bind the router's KV namespace as OAUTH_KV_SHARED, or remove the host from ROUTER_HOSTS."
    );
    this.name = "RouterLoginStoreUnboundError";
  }
}

/**
 * A copy of `env` whose `OAUTH_KV` is the router's shared store.
 *
 * Drops `OAUTH_PROVIDER` from the copy. OAuthProvider builds its helpers
 * (`revokeGrant`, `completeAuthorization`, `lookupClient`, …) once, bound to
 * whatever `OAUTH_KV` the env had, and caches them on the env object
 * (`if (!env.OAUTH_PROVIDER) env.OAUTH_PROVIDER = …`). A copy that kept a
 * cached helper would read and write the Worker's own store while the rest of
 * the request used the shared one. Without it, OAuthProvider builds fresh
 * helpers on the copy, bound to the shared store. The original env is never
 * changed.
 *
 * @throws {RouterLoginStoreUnboundError} When `OAUTH_KV_SHARED` isn't bound
 */
export function withRouterLoginStore(env: HostedMcpEnv): HostedMcpEnv {
  if (!env.OAUTH_KV_SHARED) throw new RouterLoginStoreUnboundError();
  const { OAUTH_PROVIDER: _cachedForOwnStore, ...rest } = env;
  return { ...rest, OAUTH_KV: env.OAUTH_KV_SHARED } as HostedMcpEnv;
}

/**
 * The env a request should use: the router's store for a request on a router
 * host, otherwise `env` unchanged.
 *
 * @throws {RouterLoginStoreUnboundError} On a router host without `OAUTH_KV_SHARED`
 */
export function loginStoreEnvForRequest(request: Request, env: HostedMcpEnv): HostedMcpEnv {
  return isRouterHost(request, env) ? withRouterLoginStore(env) : env;
}

/**
 * Whether an MCP session was started through a router host, from the
 * `viaRouter` mark `createSiteRoutingApiHandler` put on its props.
 * `registerChainedTools` registers nothing for such a session; a Worker can
 * also use this to skip loading a chained server's collections it won't use.
 */
export function isRouterSession(props: Partial<AuthProps> | undefined): boolean {
  return props?.viaRouter === true;
}

/**
 * The env an MCP session should use, from the `viaRouter` mark
 * `createSiteRoutingApiHandler` put on its props: the router's store when the
 * session was started through a router host, otherwise `env` unchanged.
 *
 * @throws {RouterLoginStoreUnboundError} When marked but `OAUTH_KV_SHARED` isn't bound
 */
export function loginStoreEnvForSession(env: HostedMcpEnv, props: Partial<AuthProps> | undefined): HostedMcpEnv {
  return isRouterSession(props) ? withRouterLoginStore(env) : env;
}
