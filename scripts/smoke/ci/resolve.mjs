#!/usr/bin/env node
/**
 * Decide what a consumer-smoke run tests, and pin all of it to commits once,
 * so every job (and the confirmation rerun) sees the same code.
 *
 *   release  consumers at the tag of their npm `latest` release; editor-cms
 *            keeps the mcp-dev in its lockfile. Only the SDK changes.
 *   feature  consumers at DEV_REF / EDITOR_REF; editor-cms gets the mcp-dev
 *            built from DEV_REF in the same run.
 *
 * Env: MODE, BASE_REF, DEV_REF, EDITOR_REF. Writes GITHUB_OUTPUT.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const mode = process.env.MODE || "release";
if (!["release", "feature"].includes(mode)) throw new Error(`unknown mode ${mode}`);

const CONSUMERS = {
  dev: { repo: "umbraco/Umbraco-CMS-MCP-Dev", pkg: "@umbraco-cms/mcp-dev", ref: process.env.DEV_REF || "dev", shards: 6 },
  editor: { repo: "umbraco/Umbraco-CMS-MCP-Editor", pkg: "@umbraco-cms/mcp-editor", ref: process.env.EDITOR_REF || "dev", shards: 4 },
};
const latest = (pkg) => execFileSync("npm", ["view", `${pkg}@latest`, "version"], { encoding: "utf8" }).trim();

function shaOf(repo, ref) {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  if (!/^[\w][\w./-]*$/.test(ref)) throw new Error(`bad ref ${ref}`);
  const names = [`refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`];
  const rows = execFileSync("git", ["ls-remote", `https://github.com/${repo}.git`, ...names], { encoding: "utf8" })
    .trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
  for (const name of names) {
    const hit = rows.find(([, n]) => n === name);
    if (hit) return hit[0];
  }
  throw new Error(`${repo} has no branch or tag ${ref}`);
}

const legs = [];
const summary = [`## Consumer smoke: ${mode}`, "", "| | Ref | Commit |", "|---|---|---|"];
const out = { mode, released_sdk: latest("@umbraco-cms/mcp-server-sdk") };
const base = shaOf("umbraco/Umbraco-MCP-Base", process.env.BASE_REF || "dev");
out.base_sha = base;
summary.push(`| Base | ${process.env.BASE_REF || "dev"} | ${base} |`);
for (const [consumer, c] of Object.entries(CONSUMERS)) {
  const ref = mode === "release" ? `v${latest(c.pkg)}` : c.ref;
  const sha = shaOf(c.repo, ref);
  out[`${consumer}_sha`] = sha;
  summary.push(`| ${c.repo} | ${ref} | ${sha} |`);
  const leg = (suite, shard = "") => {
    const id = [consumer, suite, shard.replace("/", "of")].filter(Boolean).join("-");
    legs.push({ id, consumer, repo: c.repo, sha, suite, shard });
  };
  for (let i = 1; i <= c.shards; i++) leg("jest", `${i}/${c.shards}`);
  leg("e2e");
  leg("checks");
}
out.legs = JSON.stringify(legs);
summary.push("", `Compared with released SDK ${out.released_sdk} when something fails.`);

const text = Object.entries(out).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
console.log(text);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n") + "\n");
