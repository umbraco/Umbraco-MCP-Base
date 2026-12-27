#!/usr/bin/env node
/**
 * Checks a deployed chained host (the `chained-host` stage): an MCP that
 * proxies the Editor MCP, which chains mcp-dev in-process.
 *
 *   node scripts/smoke/chained-check.mjs <saved-sign-in> --host-dir <dir>
 *        [--editor-modes <csv>] [--editor-collections <csv>] [--readonly] [--writes]
 *        [--umbraco-version <x.y.z>]
 *
 * <saved-sign-in> is a sign-in kept with `hosted-check.mjs --save <name>`
 * against the chained host. Its token is read from the state dir and never
 * printed.
 *
 *   --host-dir         the chained host's directory (<smoke>/chained-host). The
 *                      expected tool list is computed from the Editor package
 *                      installed there.
 *   --editor-modes     the Editor modes the host should expose, after the admin
 *                      config (UMBRACO_TOOL_MODES) and the consent choices are
 *                      combined. "" expects no Editor tools. Default "content".
 *   --editor-collections  narrow those modes to these collections, when only
 *                      some of a mode's collections were ticked on consent
 *   --readonly         expect only the read-only Editor tools of those modes
 *   --umbraco-version  the site's Umbraco version, for version-gated tools
 *   --writes           create pages and move them to the recycle bin through
 *                      the proxied tools, checking that the confirmation prompt
 *                      reaches the client and is obeyed:
 *                        decline → prompt, the page stays
 *                        accept  → prompt, the page goes
 *                        client without elicitation → no prompt, the page goes
 *                      Creates pages named "smoke-chained-<time> …" at the
 *                      content root. Run it only against the smoke test site.
 *
 * Exit code 1 on any failed check.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../package.json"));
const load = (spec) => import(pathToFileURL(require.resolve(spec)).href);
const { Client } = await load("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await load("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { ElicitRequestSchema } = await load("@modelcontextprotocol/sdk/types.js");

const argv = process.argv.slice(2);
const saved = argv[0];
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
const hostDir = opt("host-dir");
if (!saved || saved.startsWith("--") || !hostDir) {
  console.error("usage: chained-check.mjs <saved-sign-in> --host-dir <dir> [--editor-modes <csv>] [--editor-collections <csv>] [--readonly] [--writes] [--umbraco-version <x.y.z>]");
  process.exit(2);
}
const editorModes = opt("editor-modes", "content").split(",").map((m) => m.trim()).filter(Boolean);
const editorCollections = opt("editor-collections")?.split(",").map((c) => c.trim()).filter(Boolean);
const readonly = flag("readonly");
const writes = flag("writes");
const umbracoVersion = opt("umbraco-version");

const PREFIX = "editor--";
const HOST_TOOLS = ["host-ping"];

const stateDir = process.env.SMOKE_HOSTED_STATE ?? join(homedir(), "Projects/mcp-smoke/.hosted-state");
const stateFile = join(stateDir, `${saved}.json`);
if (!existsSync(stateFile)) {
  console.error(`no saved sign-in '${saved}' in ${stateDir} (run hosted-check.mjs <url> --save ${saved})`);
  process.exit(2);
}
const { mcpUrl, accessToken } = JSON.parse(readFileSync(stateFile, "utf8"));

const failures = [];
const fail = (m) => (failures.push(m), console.log(`  FAIL ${m}`));
const pass = (m) => console.log(`  ok   ${m}`);
const check = (cond, m) => (cond ? pass(m) : fail(m));

// --- Expected Editor tools, from the Editor package the host runs ------------
const hostModules = join(resolve(hostDir), "node_modules");
const editor = await import(pathToFileURL(join(hostModules, "@umbraco-cms/mcp-editor/dist/collections.js")).href);
const sdk = await import(pathToFileURL(join(hostModules, "@umbraco-cms/mcp-server-sdk/dist/index.js")).href);

const unknownModes = editorModes.filter((m) => !editor.allModeNames.includes(m));
if (unknownModes.length) {
  console.error(`unknown Editor modes: ${unknownModes.join(", ")} (known: ${editor.allModeNames.join(", ")})`);
  process.exit(2);
}
const wantCollections = new Set(
  editor.allModes
    .filter((m) => editorModes.includes(m.name))
    .flatMap((m) => m.collections)
    .filter((c) => !editorCollections || editorCollections.includes(c)),
);
const user = sdk.createPermissiveCodegenUser();
const expected = new Set();
for (const collection of editor.collections) {
  if (!wantCollections.has(collection.metadata.name)) continue;
  for (const tool of collection.tools(user, { umbracoVersion })) {
    if (readonly && !(tool.annotations?.readOnlyHint || tool.isReadOnly)) continue;
    expected.add(tool.name);
  }
}

// --- MCP clients ---------------------------------------------------------------
async function connect(elicit) {
  const client = new Client(
    { name: "smoke-chained-check", version: "0" },
    { capabilities: elicit === "none" ? {} : { elicitation: { form: {} } } },
  );
  const prompts = [];
  if (elicit !== "none") {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      prompts.push(req.params.message);
      return { action: elicit, content: {} };
    });
  }
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  return { client, prompts };
}

function output(result) {
  if (result.structuredContent) return result.structuredContent;
  const text = result.content?.find((c) => c.type === "text")?.text;
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}
const textOf = (result) => (result.content?.find((c) => c.type === "text")?.text ?? "").slice(0, 200);

console.log(`\nchained-check ${mcpUrl}`);
console.log(
  `       expecting Editor modes [${editorModes.join(", ") || "none"}]` +
    `${editorCollections ? `, collections [${editorCollections.join(", ")}]` : ""}${readonly ? ", read-only" : ""}: ${expected.size} tools`,
);

const main = await connect("accept");

// --- 1. Tool list, by name ------------------------------------------------------
const { tools } = await main.client.listTools();
const names = tools.map((t) => t.name);
const proxied = new Set(names.filter((n) => n.startsWith(PREFIX)).map((n) => n.slice(PREFIX.length)));
const own = names.filter((n) => !n.startsWith(PREFIX));
check(HOST_TOOLS.every((t) => own.includes(t)), `host's own tools listed: ${own.join(", ") || "(none)"}`);
const missing = [...expected].filter((n) => !proxied.has(n));
const extra = [...proxied].filter((n) => !expected.has(n));
check(missing.length === 0 && extra.length === 0, `proxied Editor tools = expected (${proxied.size} listed, ${expected.size} expected)`);
if (missing.length) console.log(`       missing: ${missing.join(", ")}`);
if (extra.length) console.log(`       not expected: ${extra.join(", ")}`);

const has = (tool) => proxied.has(tool);
async function call(client, tool, args) {
  return client.callTool({ name: PREFIX + tool, arguments: args });
}

// --- 2. A proxied read, through the Editor to mcp-dev ---------------------------
if (has("search-content")) {
  const r = await call(main.client, "search-content", { query: "Home" });
  check(!r.isError && Array.isArray(output(r)?.items), `editor--search-content → ${r.isError ? textOf(r) : `${output(r)?.items?.length} items`}`);
}

// --- 3. Proxied writes and their confirmation prompts ---------------------------
if (writes) {
  const needed = ["list-document-types", "create-page", "delete-page", "list-children"];
  const absent = needed.filter((t) => !has(t));
  if (absent.length) {
    fail(`--writes needs ${absent.map((t) => PREFIX + t).join(", ")}, not listed`);
  } else {
    const types = output(await call(main.client, "list-document-types", {}))?.items ?? [];
    const docType = types.find((t) => t.alias === "home") ?? types[0];
    const atRoot = async (id) => {
      const r = await call(main.client, "list-children", {});
      return (output(r)?.items ?? []).some((item) => item.id === id);
    };
    const create = async (label) => {
      const r = await call(main.client, "create-page", { name: `smoke-chained-${Date.now()} ${label}`, documentTypeId: docType.id });
      const id = output(r)?.id;
      check(!r.isError && id, `editor--create-page (${label}) → ${r.isError ? textOf(r) : "created"}`);
      return id;
    };
    const deleteWith = async (elicit, id) => {
      const { client, prompts } = await connect(elicit);
      const r = await call(client, "delete-page", { id });
      await client.close();
      return { r, prompts };
    };

    if (!docType) {
      fail("no document type to create a test page with");
    } else {
      // Decline, then accept, on the same page.
      const id = await create("confirm");
      if (id) {
        check(await atRoot(id), "test page is at the content root");
        const declined = await deleteWith("decline", id);
        check(declined.prompts.length === 1, `delete, client declines → prompt reached the client (${declined.prompts.length})`);
        check(!declined.r.isError, `delete, client declines → no error${declined.r.isError ? `: ${textOf(declined.r)}` : ""}`);
        check(await atRoot(id), "delete, client declines → page still at the content root");

        const accepted = await deleteWith("accept", id);
        check(accepted.prompts.length === 1, `delete, client accepts → prompt reached the client (${accepted.prompts.length})`);
        check(!accepted.r.isError, `delete, client accepts → no error${accepted.r.isError ? `: ${textOf(accepted.r)}` : ""}`);
        check(!(await atRoot(id)), "delete, client accepts → page gone from the content root");
      }

      // A client without elicitation: the host's own approval step is the consent.
      const id2 = await create("no-elicitation");
      if (id2) {
        const none = await deleteWith("none", id2);
        check(none.prompts.length === 0, "delete, client without elicitation → no prompt");
        check(!none.r.isError, `delete, client without elicitation → no error${none.r.isError ? `: ${textOf(none.r)}` : ""}`);
        check(!(await atRoot(id2)), "delete, client without elicitation → page gone from the content root");
      }
      console.log("       (deleted test pages are in the recycle bin)");
    }
  }
}

await main.client.close();
console.log(failures.length ? `\n${failures.length} check(s) FAILED` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
