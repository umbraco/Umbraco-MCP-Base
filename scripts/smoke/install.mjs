/**
 * Point a consumer checkout at given versions of this repo's packages and
 * prove it ends up with exactly one copy of each. Shared by the local
 * harness (smoke-consumers.mjs) and CI (ci/install-sdk.mjs).
 */
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const run = (cmd, cwd, stdio = "inherit") => execSync(cmd, { cwd, stdio, encoding: "utf8" });
/** `npm ls` exits non-zero on any unrelated peer problem but still prints the tree. */
const npmLs = (cmd, cwd) => {
  try {
    return run(cmd, cwd, ["ignore", "pipe", "ignore"]);
  } catch (err) {
    return err.stdout ?? "";
  }
};

/** @param set package name → spec (`file:…tgz` or a version) */
export function installPackages(dir, set) {
  const pj = join(dir, "package.json");
  const json = JSON.parse(readFileSync(pj, "utf8"));
  for (const [dep, spec] of Object.entries(set)) {
    for (const field of ["dependencies", "devDependencies"]) {
      if (json[field]?.[dep]) json[field][dep] = spec;
    }
  }
  // overrides: a top-level override must match the direct dep spec exactly,
  // so use the `$dep` reference form.
  json.overrides = { ...(json.overrides ?? {}) };
  for (const dep of Object.keys(set)) json.overrides[dep] = `$${dep}`;
  writeFileSync(pj, JSON.stringify(json, null, 2) + "\n");
  console.log(`\n$ (${dir}) npm install`);
  run(`npm install --no-audit --no-fund`, dir);

  for (const dep of Object.keys(set)) {
    const out = npmLs(`npm ls ${dep} --all --parseable --long`, dir);
    const versions = new Set(out.trim().split("\n").filter(Boolean).map((l) => l.split(":")[1]));
    console.log(`  ${dep}: ${[...versions].join(", ") || "(not installed)"}`);
    if (versions.size !== 1) {
      throw new Error(`${dir}: expected one copy of ${dep}, found ${versions.size} — chained servers would get separate SDK singletons`);
    }
  }
  const tree = npmLs(`npm ls @umbraco-cms/mcp-server-sdk --all`, dir);
  if (/invalid/.test(tree)) {
    console.error(tree);
    throw new Error(`${dir}: invalid @umbraco-cms/mcp-server-sdk resolution`);
  }
}
