/**
 * OAuth provider version check for Workers that share a router's login store.
 *
 * Every Worker behind a router reads and writes the same login records
 * (`OAUTH_KV_SHARED`, see `login-store.ts`) through its own bundled copy of
 * `@cloudflare/workers-oauth-provider`. A Worker on an incompatible version
 * could misread those records without failing loudly. So the router records
 * its provider version in the store (`writeOAuthProviderMarker`), and each
 * Worker compares its own against it on router requests and logs a warning on
 * every such request while they differ, naming the Worker and both versions,
 * which feeds the existing log alerting. It never blocks a request: a CI check
 * that fails the deploy is the backstop.
 *
 * The version is the one the Worker's own bundler resolves: this import is
 * left external when this package is built (`tsup.config.ts`), so it is
 * resolved from the Worker's `node_modules` at deploy time, the same copy the
 * Worker's `OAuthProvider` import resolves.
 */

import providerPackage from "@cloudflare/workers-oauth-provider/package.json" with { type: "json" };

/** KV key of the marker record. No prefix the provider or this package uses starts with `meta:`. */
export const OAUTH_PROVIDER_MARKER_KEY = "meta:oauth-provider";

/** The `@cloudflare/workers-oauth-provider` version this Worker bundles. */
export const BUNDLED_OAUTH_PROVIDER_VERSION: string = providerPackage.version;

/** How long an isolate reuses the marker it read, so router requests don't each cost a KV read. */
const MARKER_CACHE_MS = 5 * 60 * 1000;

/** The marker record as stored. */
export interface OAuthProviderMarker {
  /** The provider version the router bundles. */
  version: string;
  /** Who wrote it, e.g. the router Worker's name. */
  writtenBy: string;
  /** ISO 8601 time it was written. */
  writtenAt: string;
}

function parseVersion(version: string): [number, number] | null {
  const match = /^(\d+)\.(\d+)\.\d+/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/**
 * Whether two provider versions can share login records: the same major, and
 * while the major is 0, the same minor (`0.8.2` and `0.8.3` yes, `0.8.x` and
 * `0.9.x` no). The library doesn't document what its record format promises,
 * so this follows semver's rule for 0.x. Anything unparseable is incompatible.
 */
export function areOAuthProviderVersionsCompatible(a: string, b: string): boolean {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return false;
  if (left[0] !== right[0]) return false;
  return left[0] > 0 || left[1] === right[1];
}

/**
 * Records the provider version in a router's login store. For the router
 * Worker to call (for example on deploy or at startup); Workers behind it
 * only read the marker.
 */
export async function writeOAuthProviderMarker(
  kv: KVNamespace,
  writtenBy: string,
  version: string = BUNDLED_OAUTH_PROVIDER_VERSION,
  now: Date = new Date()
): Promise<void> {
  const marker: OAuthProviderMarker = { version, writtenBy, writtenAt: now.toISOString() };
  await kv.put(OAUTH_PROVIDER_MARKER_KEY, JSON.stringify(marker));
}

type MarkerRead =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "found"; marker: OAuthProviderMarker };

const markerCache = new WeakMap<object, { readAt: number; read: MarkerRead }>();

async function readMarker(kv: KVNamespace, now: number): Promise<MarkerRead> {
  const cached = markerCache.get(kv);
  if (cached && now - cached.readAt < MARKER_CACHE_MS) return cached.read;

  const raw = await kv.get(OAUTH_PROVIDER_MARKER_KEY);
  let read: MarkerRead;
  if (raw === null) {
    read = { kind: "missing" };
  } else {
    try {
      const parsed = JSON.parse(raw) as Partial<OAuthProviderMarker>;
      read =
        typeof parsed?.version === "string"
          ? {
              kind: "found",
              marker: {
                version: parsed.version,
                writtenBy: typeof parsed.writtenBy === "string" ? parsed.writtenBy : "unknown",
                writtenAt: typeof parsed.writtenAt === "string" ? parsed.writtenAt : "unknown",
              },
            }
          : { kind: "unreadable" };
    } catch {
      read = { kind: "unreadable" };
    }
  }
  markerCache.set(kv, { readAt: now, read });
  return read;
}

/** Keeps a value from the store to something safe to put on one log line. */
function logSafe(value: string): string {
  return value.replace(/[^\w.+\-:]/g, "?").slice(0, 64);
}

/**
 * Compares this Worker's provider version with the router's marker in `kv`
 * and logs a warning when they're incompatible or the marker is unreadable.
 * A missing marker (no router has written one yet) is logged once per read
 * as information only. Never throws: a failed check must not fail the
 * request.
 *
 * @param kv - The router's login store (the request's `OAUTH_KV` after the
 *   router-host swap)
 * @param workerName - Named in the warning, e.g. `options.name`
 */
export async function warnOnOAuthProviderMismatch(
  kv: KVNamespace,
  workerName: string,
  version: string = BUNDLED_OAUTH_PROVIDER_VERSION,
  now: number = Date.now()
): Promise<void> {
  try {
    const cached = markerCache.get(kv);
    const fresh = !cached || now - cached.readAt >= MARKER_CACHE_MS;
    const read = await readMarker(kv, now);
    const worker = logSafe(workerName);

    if (read.kind === "missing") {
      if (fresh) {
        console.log(
          `[mcp-hosted] no OAuth provider marker in the router's login store; skipping the version check worker=${worker} worker_version=${logSafe(version)}`
        );
      }
      return;
    }
    if (read.kind === "unreadable") {
      console.warn(
        `[mcp-hosted] OAuth provider marker in the router's login store is unreadable worker=${worker} worker_version=${logSafe(version)}`
      );
      return;
    }
    if (!areOAuthProviderVersionsCompatible(version, read.marker.version)) {
      console.warn(
        `[mcp-hosted] OAuth provider version mismatch: this Worker may misread the router's logins worker=${worker} worker_version=${logSafe(version)} router_version=${logSafe(read.marker.version)} marker_written_by=${logSafe(read.marker.writtenBy)}`
      );
    }
  } catch (error) {
    console.error(
      `[mcp-hosted] OAuth provider version check failed; continuing error=${error instanceof Error ? logSafe(error.name) : "unknown"}`
    );
  }
}
