#!/usr/bin/env node
/**
 *   node install-sdk.mjs <consumer-dir> --tarballs <dir>      SDK under test
 *   node install-sdk.mjs <consumer-dir> --released <version>  released SDK
 *
 * Only the SDK packages change; everything else stays on the consumer's
 * lockfile. With --tarballs, a mcp-dev tarball in the same folder (feature
 * mode) is installed too when the consumer depends on mcp-dev; add
 * --mcp-dev <dir> to do the same alongside --released.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { installPackages } from "../install.mjs";

const [dirArg, ...argv] = process.argv.slice(2);
const opt = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const dir = resolve(dirArg);
const tarballs = opt("--tarballs");
const released = opt("--released");
if (!tarballs === !released) {
  console.error("usage: install-sdk.mjs <consumer-dir> --tarballs <dir> | --released <version> [--mcp-dev <dir>]");
  process.exit(2);
}

const find = (folder, prefix) => {
  const hit = existsSync(folder) && readdirSync(folder).find((f) => f.startsWith(prefix) && f.endsWith(".tgz"));
  return hit ? `file:${resolve(folder, hit)}` : undefined;
};
const set = {};
for (const pkg of ["mcp-server-sdk", "mcp-hosted"]) {
  const spec = released ?? find(tarballs, `umbraco-cms-${pkg}-`);
  if (!spec) throw new Error(`no ${pkg} tarball in ${tarballs}`);
  set[`@umbraco-cms/${pkg}`] = spec;
}
const { dependencies = {} } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const mcpDev = find(opt("--mcp-dev") ?? tarballs ?? "", "umbraco-cms-mcp-dev-");
if (mcpDev && dependencies["@umbraco-cms/mcp-dev"]) set["@umbraco-cms/mcp-dev"] = mcpDev;
installPackages(dir, set);
