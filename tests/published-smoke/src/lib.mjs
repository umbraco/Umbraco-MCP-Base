/**
 * Pure helpers for the published-package smoke test. No I/O here, so
 * everything in this file is covered by lib.test.mjs.
 */

import semver from "semver";

/** Major-pinned support tags, e.g. `lts-17` and `sts-18`. */
const MAJOR_TAG = /^(lts|sts)-(\d+)$/;

/** Pre-release dist-tags considered for the `prerelease` channel. */
const PRERELEASE_TAGS = ["rc", "beta"];

/**
 * The channels `auto` stands for: every `lts-<N>` / `sts-<N>` tag the package
 * has (oldest major first), then `latest`, then `prerelease`. Reading them from
 * the package means a new support line (say `lts-21`) is tested without a
 * workflow change.
 *
 * @param {Record<string, string>} distTags
 */
export function autoChannels(distTags) {
  const pinned = Object.keys(distTags)
    .filter((t) => MAJOR_TAG.test(t))
    .sort((a, b) => Number(MAJOR_TAG.exec(a)[2]) - Number(MAJOR_TAG.exec(b)[2]));
  return [...pinned, "latest", "prerelease"];
}

/**
 * Turn a package's dist-tags into one target per requested channel.
 *
 * - `auto` expands to `autoChannels()`.
 * - `lts-<N>` / `sts-<N>` use that tag, and the version it points at must be major N.
 *   A tag on the wrong major is exactly the kind of release mistake this
 *   smoke test exists to catch, so it becomes a FAIL target.
 * - `latest` uses `latest`.
 * - `prerelease` uses the highest of `rc` / `beta`, but only while it is ahead
 *   of `latest` (same rule as `published-cli-smoke` in scheduled-daily.yml):
 *   once a stable ships, the old pre-release tag is stale and never fixed.
 *
 * @param {Record<string, string>} distTags
 * @param {string[]} channels
 * @returns {Array<{ channel: string, tag?: string, version?: string, skip?: string, fail?: string }>}
 */
export function resolveChannels(distTags, channels) {
  const expanded = channels.flatMap((c) => (c === "auto" ? autoChannels(distTags) : [c]));
  return [...new Set(expanded)].map((channel) => {
    if (channel === "prerelease") return resolvePrerelease(distTags);

    const tag = channel;
    const version = distTags[tag];
    if (!version) return { channel, tag, skip: `no "${tag}" dist-tag` };

    const pinned = MAJOR_TAG.exec(tag);
    if (pinned && String(semver.major(version)) !== pinned[2]) {
      return { channel, tag, version, fail: `"${tag}" points at ${version}, which is not Umbraco ${pinned[2]}` };
    }
    return { channel, tag, version };
  });
}

function resolvePrerelease(distTags) {
  const channel = "prerelease";
  const latest = distTags.latest;
  const candidates = PRERELEASE_TAGS.filter((t) => semver.valid(distTags[t])).map((t) => ({
    tag: t,
    version: distTags[t],
  }));
  if (candidates.length === 0) return { channel, skip: "no rc or beta dist-tag" };

  candidates.sort((a, b) => semver.rcompare(a.version, b.version));
  const best = candidates[0];
  if (latest && !semver.gt(best.version, latest)) {
    return { channel, tag: best.tag, version: best.version, skip: `${best.tag} ${best.version} is not ahead of latest ${latest}` };
  }
  return { channel, tag: best.tag, version: best.version };
}

/**
 * Validate a comma-separated channel list.
 * @param {string} value
 * @returns {string[]}
 */
export function parseChannels(value) {
  const channels = value
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  for (const c of channels) {
    if (!["auto", "latest", "prerelease"].includes(c) && !MAJOR_TAG.test(c)) {
      throw new Error(`unknown channel "${c}" (expected auto, latest, prerelease, lts-<major> or sts-<major>)`);
    }
  }
  if (channels.length === 0) throw new Error("no channels given");
  return channels;
}

/**
 * The test site credentials for an Umbraco major, from SMOKE_* env vars.
 * Returns null when any of the three is missing, so the target SKIPs.
 *
 * @param {Record<string, string | undefined>} env
 * @param {number} major
 */
export function credentialsFor(env, major) {
  const baseUrl = clean(env[`SMOKE_BASE_URL_${major}`]);
  const clientId = clean(env[`SMOKE_CLIENT_ID_${major}`]);
  const clientSecret = clean(env[`SMOKE_CLIENT_SECRET_${major}`]);
  if (!baseUrl || !clientId || !clientSecret) return null;
  return { baseUrl, clientId, clientSecret };
}

function clean(value) {
  const v = value?.trim();
  return v ? v : undefined;
}

/**
 * Pull a listing out of a tool result: structuredContent, or JSON in the
 * first text block; an array or an object with `items[]`. Same contract as
 * the hosted health check (Umbraco-Cloud-MCP-Infrastructure health-check/src/check.ts),
 * so both checks prove the same thing. An empty listing is fine: the test
 * sites are blank instances.
 *
 * @returns {unknown[]}
 */
export function parseListing(result) {
  if (result?.isError) {
    throw new Error(`tool returned isError: ${firstText(result.content) ?? "(no message)"}`);
  }
  let payload = result?.structuredContent;
  if (payload === undefined) {
    const text = firstText(result?.content);
    if (text === undefined) throw new Error("tool result had no structuredContent and no text content");
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`tool result text is not JSON: ${truncate(text, 200)}`);
    }
  }
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object" && Array.isArray(payload.items)) return payload.items;
  throw new Error("tool result did not expose an items[] listing");
}

function firstText(content) {
  if (!Array.isArray(content)) return undefined;
  return content.find((c) => c?.type === "text")?.text;
}

/**
 * The SDK's startup version check prints this to stderr (and blocks tools)
 * when the connected site's major differs from the one the package targets.
 * See packages/mcp-server-sdk/src/version-check/check-umbraco-version.ts.
 *
 * @param {string} stderr
 * @returns {string | undefined} the offending line
 */
export function findVersionMismatch(stderr) {
  return stderr.split(/\r?\n/).find((line) => line.includes("Version Mismatch"));
}

/** @param {string} text */
export function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** @param {string} text @param {number} lines */
export function tail(text, lines) {
  return text.split(/\r?\n/).filter(Boolean).slice(-lines).join("\n");
}

/**
 * Markdown summary for $GITHUB_STEP_SUMMARY.
 * @param {string} pkg
 * @param {Array<{ channel: string, version?: string, status: string, detail: string }>} results
 */
export function markdownSummary(pkg, results) {
  const icon = { PASS: "✅", FAIL: "❌", SKIP: "⏭️" };
  const rows = results.map(
    (r) => `| ${r.channel} | ${r.version ?? "–"} | ${icon[r.status] ?? ""} ${r.status} | ${escapeCell(r.detail)} |`,
  );
  return [`### Published smoke: \`${pkg}\``, "", "| Channel | Version | Result | Detail |", "|---|---|---|---|", ...rows, ""].join(
    "\n",
  );
}

function escapeCell(text) {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>");
}
