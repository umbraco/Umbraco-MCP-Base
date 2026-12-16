#!/usr/bin/env node
/**
 * Smoke test for a published Umbraco MCP npm package: run it the way a
 * customer does (`npx -y <pkg>@<version>` over stdio), then prove it starts,
 * reports the right version, registers its tools and can do one read-only
 * round-trip to an Umbraco Cloud test site of the matching major.
 *
 *   node src/run.mjs --package @umbraco-forms/mcp --probe-tool list-forms
 *       [--channels auto]                       which dist-tags to test (default: every lts-N/sts-N, latest, prerelease)
 *       [--version 18.3.5]                      test this exact version instead (after a release);
 *                                               waits for it to appear on npm first
 *       [--wait-minutes 45]                     how long --version waits for npm
 *       [--min-tools 1]                         fail if fewer tools are registered
 *
 * Test site per Umbraco major (a major with any of the three unset SKIPs):
 *   SMOKE_BASE_URL_<major>, SMOKE_CLIENT_ID_<major>, SMOKE_CLIENT_SECRET_<major>
 *
 * Exit code: 0 when nothing failed (skips are reported, not hidden), 1 when a
 * target failed, 2 on bad usage.
 */

import { execFile } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import semver from "semver";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  credentialsFor,
  findVersionMismatch,
  markdownSummary,
  parseChannels,
  parseListing,
  resolveChannels,
  tail,
} from "./lib.mjs";

const run = promisify(execFile);

/** Starting includes `npx` installing the package, so allow a few minutes. */
const CONNECT_TIMEOUT_MS = 5 * 60_000;
const CALL_TIMEOUT_MS = 90_000;
const NPM_POLL_MS = 30_000;

function usage(message) {
  console.error(message);
  console.error("Usage: node src/run.mjs --package <name> --probe-tool <tool> [--channels ...] [--version x.y.z] [--min-tools N]");
  process.exit(2);
}

async function npmView(spec, field) {
  const { stdout } = await run("npm", ["view", spec, field, "--json"], { maxBuffer: 10 * 1024 * 1024 });
  return stdout.trim() ? JSON.parse(stdout) : undefined;
}

/** Poll npm until `pkg@version` exists. The npm publish runs in Azure DevOps, after the GitHub release. */
async function waitForPublish(pkg, version, waitMinutes) {
  const deadline = Date.now() + waitMinutes * 60_000;
  for (;;) {
    try {
      if ((await npmView(`${pkg}@${version}`, "version")) === version) return true;
    } catch {
      // E404 until it's published.
    }
    if (Date.now() >= deadline) return false;
    console.log(`  ${pkg}@${version} is not on npm yet; checking again in ${NPM_POLL_MS / 1000}s...`);
    await new Promise((r) => setTimeout(r, NPM_POLL_MS));
  }
}

/** Run one package version against one test site. */
async function smoke({ pkg, version, probeTool, minTools, creds }) {
  const cwd = mkdtempSync(path.join(tmpdir(), "mcp-smoke-")); // no repo node_modules, no stray .env
  const env = {
    ...getDefaultEnvironment(),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    UMBRACO_BASE_URL: creds.baseUrl,
    UMBRACO_CLIENT_ID: creds.clientId,
    UMBRACO_CLIENT_SECRET: creds.clientSecret,
  };
  // Local runs against https://localhost only; the SDK refuses this for a remote site.
  if (process.env.SMOKE_NODE_TLS_REJECT_UNAUTHORIZED) {
    env.NODE_TLS_REJECT_UNAUTHORIZED = process.env.SMOKE_NODE_TLS_REJECT_UNAUTHORIZED;
  }

  const transport = new StdioClientTransport({
    command: "npx",
    args: ["-y", `${pkg}@${version}`],
    env,
    cwd,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  const client = new Client({ name: "umbraco-mcp-published-smoke", version: "1.0.0" });
  try {
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (err) {
      throw new Error(`server did not start: ${message(err)}`, { cause: err });
    }

    const reported = client.getServerVersion()?.version;
    if (reported !== version) {
      throw new Error(`server reports version ${reported ?? "(none)"}, expected ${version}`);
    }

    const tools = [];
    let cursor;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { timeout: CALL_TIMEOUT_MS });
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    if (tools.length < minTools) throw new Error(`only ${tools.length} tools registered, expected at least ${minTools}`);
    if (!tools.some((t) => t.name === probeTool)) throw new Error(`probe tool "${probeTool}" is not listed`);

    let items;
    try {
      const result = await client.callTool({ name: probeTool, arguments: {} }, undefined, { timeout: CALL_TIMEOUT_MS });
      items = parseListing(result);
    } catch (err) {
      // A wrong-major tag blocks tools; name that instead of the generic block message.
      const mismatch = findVersionMismatch(stderr);
      throw new Error(mismatch ? mismatch.trim() : `${probeTool}: ${message(err)}`, { cause: err });
    }
    const mismatch = findVersionMismatch(stderr);
    if (mismatch) throw new Error(mismatch.trim());

    return `${tools.length} tools, ${probeTool}: ${items.length} item${items.length === 1 ? "" : "s"}`;
  } catch (err) {
    const log = tail(stderr, 25);
    if (log) err.message += `\n--- server stderr (last lines) ---\n${log}`;
    throw err;
  } finally {
    await client.close().catch(() => {});
    rmSync(cwd, { recursive: true, force: true });
  }
}

function message(err) {
  return err instanceof Error ? err.message : String(err);
}

async function main() {
  let args;
  try {
    ({ values: args } = parseArgs({
      options: {
        package: { type: "string" },
        "probe-tool": { type: "string" },
        channels: { type: "string", default: "auto" },
        version: { type: "string" },
        "wait-minutes": { type: "string", default: "45" },
        "min-tools": { type: "string", default: "1" },
      },
    }));
  } catch (err) {
    usage(message(err));
  }
  const pkg = args.package;
  const probeTool = args["probe-tool"];
  if (!pkg || !probeTool) usage("--package and --probe-tool are required.");
  const minTools = Number(args["min-tools"]);
  const waitMinutes = Number(args["wait-minutes"]);
  if (!Number.isInteger(minTools) || minTools < 0) usage("--min-tools must be a whole number.");
  if (!(waitMinutes >= 0)) usage("--wait-minutes must be a number.");

  /** @type {Array<{ channel: string, tag?: string, version?: string, skip?: string, fail?: string }>} */
  let targets;
  if (args.version) {
    const version = args.version;
    if (!semver.valid(version)) usage(`--version "${version}" is not a version.`);
    console.log(`Waiting for ${pkg}@${version} on npm (up to ${waitMinutes} min)...`);
    targets = (await waitForPublish(pkg, version, waitMinutes))
      ? [{ channel: "release", version }]
      : [{ channel: "release", version, fail: `${pkg}@${version} did not appear on npm within ${waitMinutes} min (check the Azure DevOps publish)` }];
  } else {
    let channels;
    try {
      channels = parseChannels(args.channels);
    } catch (err) {
      usage(message(err));
    }
    const distTags = (await npmView(pkg, "dist-tags")) ?? {};
    console.log(`${pkg} dist-tags: ${JSON.stringify(distTags)}`);
    targets = resolveChannels(distTags, channels);
  }

  const results = [];
  for (const t of targets) {
    const label = `${t.channel}${t.tag && t.tag !== t.channel ? ` (${t.tag})` : ""}`;
    console.log(`\n→ ${pkg} ${label}${t.version ? ` = ${t.version}` : ""}`);
    const start = Date.now();
    let result;
    if (t.fail) {
      result = { status: "FAIL", detail: t.fail };
    } else if (t.skip) {
      result = { status: "SKIP", detail: t.skip };
    } else {
      const major = semver.major(t.version);
      const creds = credentialsFor(process.env, major);
      if (!creds) {
        result = { status: "SKIP", detail: `no Umbraco ${major} test site configured (SMOKE_*_${major})` };
      } else {
        try {
          const detail = await smoke({ pkg, version: t.version, probeTool, minTools, creds });
          result = { status: "PASS", detail: `${detail} (${Math.round((Date.now() - start) / 1000)}s)` };
        } catch (err) {
          result = { status: "FAIL", detail: message(err) };
        }
      }
    }
    console.log(`  ${result.status}: ${result.detail}`);
    if (result.status === "FAIL" && process.env.GITHUB_ACTIONS) {
      console.log(`::error title=${pkg} ${label}::${result.detail.split("\n")[0]}`);
    }
    results.push({ channel: label, version: t.version, ...result });
  }

  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(`\n${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped`);
  if (count("SKIP") > 0 && process.env.GITHUB_ACTIONS) {
    console.log(`::warning title=${pkg}::${count("SKIP")} target(s) skipped; see the step summary for why.`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdownSummary(pkg, results));

  process.exit(count("FAIL") > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Smoke test crashed:", err);
  process.exit(3);
});
