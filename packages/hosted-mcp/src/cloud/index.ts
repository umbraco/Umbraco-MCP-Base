/**
 * Umbraco Cloud preset for URL-based site routing.
 *
 * Wraps the generic `SiteRoutingConfig` with Cloud conventions:
 *   - URL pattern `https://{alias}.{region}.umbraco.io`
 *   - Pre-flight validation against `.well-known/oauth-authorization-server`
 *   - Cached resolution (ms-level memo, scoped to a worker isolate)
 *
 * Each Umbraco Cloud project is expected to register its own OAuth client with
 * the standardised `oauthClientId` (e.g. "mcp-cms-editor"). Public/PKCE clients
 * don't need a secret — for confidential clients, supply `resolveOauthClientSecret`.
 *
 * ### Region resolution
 *
 * One Worker serves every Cloud project for its product/type/major, and
 * those projects can live in more than one Cloud region — the `siteId`
 * extracted from `/at/:siteId` alone doesn't say which. Preferred: mint the
 * connection URL with the region already embedded as `<alias>.<region>`
 * (e.g. `/at/example-project.uksouth01/mcp`), mirroring Cloud's own
 * hostname convention — this resolves with a single validation call, no
 * guessing required. Whoever generates the URL for a customer project
 * already knows its region (it's in the project's own host), so this is
 * just carrying that value through. Legacy bare-alias URLs (`/at/<alias>/mcp`,
 * no region) fall back to the single `region` option below — the Worker
 * does not need to know every possible Cloud region up front, only the one
 * default region its bare-alias URLs target.
 */

import { siteRef } from "../telemetry/request-telemetry.js";
import type { HostedMcpEnv } from "../types/env.js";
import type {
  SiteConfig,
  SiteRoutingConfig,
  SiteRoutingResolver,
} from "../types/multi-site.js";
import { aliasOnly, regionOnly } from "./site-id.js";

export interface UmbracoCloudRoutingOptions {
  /**
   * OAuth client_id registered in each Cloud project (e.g. "mcp-cms-editor").
   * Same value across every project for a given MCP type.
   */
  oauthClientId: string;
  /**
   * Cloud region used to build the project URL (`{alias}.{region}.umbraco.io`)
   * for a `siteId` with no region embedded (legacy bare-alias URLs). Defaults
   * to `env.UMBRACO_CLOUD_REGION` at request time, or `"euwest01"` when
   * neither option nor env var is set. Never consulted for a `siteId` that
   * already carries `<alias>.<region>` — that resolves directly instead.
   */
  region?: string;
  /**
   * Resolve a per-project OAuth client_secret. Omit for PKCE / public clients
   * (recommended). When provided, the returned string is used as the
   * confidential-client secret.
   */
  resolveOauthClientSecret?: (
    siteId: string,
    env: HostedMcpEnv
  ) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Override the default validation. The default GETs
   * `https://{alias}.{region}.umbraco.io/umbraco` and sorts the result into
   * three outcomes (see `defaultValidateProject`): under 400 is "exists", a 5xx,
   * 429, timeout or other fetch error is "unreachable" (throws), and any other
   * 4xx is "missing".
   *
   * Return `true` to allow the project, `false` to reject (the router
   * surfaces this as 404). Throw to surface 502; the throw is cached for the
   * `error` TTL.
   */
  validateProject?: (
    siteId: string,
    baseUrl: string,
    env: HostedMcpEnv
  ) => boolean | Promise<boolean>;
  /**
   * Override the path prefix. Defaults to `/at/:siteId`.
   */
  pathPrefix?: string;
  /**
   * Override the runtime gate predicate. Defaults to
   * `(env) => env.UMBRACO_CLOUD_ROUTING_ENABLED === "true"` so infra
   * (`wrangler.toml [vars]`) can flip cloud mode at deploy time without
   * consumer source edits. Pass a custom predicate (or `() => true`) to
   * gate cloud routing on a different env var or always-on behaviour.
   */
  enabled?: (env: HostedMcpEnv) => boolean;
  /**
   * Cache TTLs in milliseconds. Defaults to `{ ok: 60_000, miss: 30_000, error: 10_000 }`.
   */
  cacheTtl?: {
    ok?: number;
    miss?: number;
    error?: number;
  };
}

const DEFAULT_REGION = "euwest01";
const DEFAULT_PATH_PREFIX = "/at/:siteId";
const DEFAULT_CACHE_TTL = { ok: 60_000, miss: 30_000, error: 10_000 };
// Cap to keep the per-isolate cache bounded — at this point we evict expired
// entries and, if still over the cap, drop the oldest. Stops a stream of
// unique aliases (typos, scans) from growing the Map without bound.
const MAX_CACHE_ENTRIES = 1_000;

type CacheEntry =
  | { kind: "ok"; site: SiteConfig; expiresAt: number }
  | { kind: "miss"; expiresAt: number }
  | { kind: "error"; error: unknown; expiresAt: number };

/**
 * Build a `SiteRoutingConfig` preconfigured for Umbraco Cloud.
 */
export function umbracoCloudSiteRouting(
  options: UmbracoCloudRoutingOptions
): SiteRoutingConfig {
  const ttl = { ...DEFAULT_CACHE_TTL, ...options.cacheTtl };
  const cache = new Map<string, CacheEntry>();

  const setCache = (siteId: string, entry: CacheEntry): void => {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const now = Date.now();
      for (const [key, value] of cache) {
        if (value.expiresAt <= now) cache.delete(key);
      }
      while (cache.size >= MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    cache.set(siteId, entry);
  };

  const enabled =
    options.enabled ??
    ((env: HostedMcpEnv) => env.UMBRACO_CLOUD_ROUTING_ENABLED === "true");

  const resolveSite: SiteRoutingResolver = async (siteId, env) => {
    // Defense in depth — the primary gates live in `createWorkerExport` /
    // `createDefaultHandler`, which consult the same `enabled` predicate
    // exposed below and short-circuit before this resolver is invoked.
    if (!enabled(env)) {
      return null;
    }

    const now = Date.now();
    const cached = cache.get(siteId);
    if (cached && cached.expiresAt > now) {
      // The validator's own error, so a caller sees the same thing whether or
      // not the cache answered.
      if (cached.kind === "error") throw cached.error;
      return cached.kind === "ok" ? cached.site : null;
    }

    const validator = options.validateProject ?? defaultValidateProject;

    // `<alias>.<region>` embedded in siteId (Cloud's own hostname shape) is
    // authoritative — the host below already ends up region-qualified
    // (e.g. siteId "abc.uksouth01" -> "abc.uksouth01.umbraco.io"), so no
    // region needs appending and no guessing happens. A bare alias (no
    // embedded region) gets the single default region appended instead.
    const embeddedRegion = regionOnly(siteId);
    const resolvedRegion = embeddedRegion ?? options.region ?? env.UMBRACO_CLOUD_REGION ?? DEFAULT_REGION;
    const candidateUrl = embeddedRegion
      ? `https://${siteId}.umbraco.io`
      : `https://${siteId}.${resolvedRegion}.umbraco.io`;

    let exists: boolean;
    try {
      exists = await validator(siteId, candidateUrl, env);
    } catch (err) {
      // Every TTL counts from when the probe ended, not from `now`: a probe
      // that ran into its own 5s timeout would otherwise use up half of it.
      setCache(siteId, { kind: "error", error: err, expiresAt: Date.now() + ttl.error });
      throw err;
    }
    const baseUrl = exists ? candidateUrl : undefined;

    if (!baseUrl) {
      setCache(siteId, { kind: "miss", expiresAt: Date.now() + ttl.miss });
      return null;
    }

    const oauthClientSecret = options.resolveOauthClientSecret
      ? (await options.resolveOauthClientSecret(siteId, env)) ?? undefined
      : undefined;

    const site: SiteConfig = {
      id: siteId,
      displayName: siteId,
      baseUrl,
      oauthClientId: options.oauthClientId,
      // The Cloud project's own OAuth client registration only knows its
      // bare alias (see `SiteConfig.callbackId` doc) — send that as the
      // callback path even though `id` carries the region for our own
      // routing/resolution purposes.
      ...(embeddedRegion ? { callbackId: aliasOnly(siteId) } : {}),
      // Carried separately from `id` (see `SiteConfig.region` doc) — a bare
      // alias's *effective* region for telemetry, without changing `id`
      // itself, so tenant/login-session hashes (keyed on `id`) stay stable.
      region: resolvedRegion,
      ...(oauthClientSecret ? { oauthClientSecret } : {}),
    };

    setCache(siteId, { kind: "ok", site, expiresAt: Date.now() + ttl.ok });
    return site;
  };

  return {
    pathPrefix: options.pathPrefix ?? DEFAULT_PATH_PREFIX,
    resolveSite,
    enabled,
  };
}

/**
 * Default validator — GETs `/umbraco` on the Cloud host and sorts the result
 * into three outcomes. Under 400 is "exists" (`true`). A 5xx, 429, timeout or
 * any other thrown fetch error is "unreachable": it throws, with the status or
 * the error's `name` in the message (never the error's message, which can carry
 * the hostname). Any other 4xx (404, 401, 403, ...) is "missing" (`false`).
 * An alias that can't form a valid hostname is "missing" too (`false`, logged
 * as `invalid-host`) and is never fetched. (HEAD looks tempting but Cloud's edge returns 404 for HEAD on this path.)
 */
async function defaultValidateProject(
  siteId: string,
  baseUrl: string,
  env: HostedMcpEnv
): Promise<boolean> {
  let probeUrl: string;
  try {
    probeUrl = new URL("/umbraco", baseUrl).toString();
  } catch {
    // An alias that can never be a hostname: the site can't exist.
    console.log(`site-probe site=${await siteRef(siteId, env)} invalid-host`);
    return false;
  }
  let status: number;
  try {
    const response = await fetch(probeUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
    response.body?.cancel();
    status = response.status;
  } catch (err) {
    // Deliberately reports only the error name, so the raw cause is not attached.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `site probe failed: ${err instanceof Error ? err.name : "UnknownError"}`
    );
  }
  if (status < 400) return true;
  if (status >= 500 || status === 429) {
    throw new Error(`site probe failed: status=${status}`);
  }
  console.log(`site-probe site=${await siteRef(siteId, env)} status=${status}`);
  return false;
}
