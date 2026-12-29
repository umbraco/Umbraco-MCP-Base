# Pre-release consumer smoke

Run this before cutting a release. It installs the packages from `dev` into the real consumers, [`umbraco-mcp-dev-cms`](https://github.com/umbraco/Umbraco-CMS-MCP-Dev) and `umbraco-mcp-editor-cms`, and into a freshly scaffolded project. It then runs the consumers' own test suites and checks the hosted Workers on Umbraco Cloud.

It exists because the consumers' suites have caught problems the SDK's own tests could not. Past bumps needed consumer patches after release: OTel spans silently dropped, debug logs corrupting stdio, output-schema mismatches, missing `--call` version checks.

What it does not do:

- It never pushes. Pushing `release/*` publishes to MyGet, and that version can't be republished.
- It never touches your checkouts or your everyday demo site. Every repo is a detached worktree under the smoke root, and the Umbraco sites run on side ports with their own databases.

## In CI

`.github/workflows/consumer-smoke.yml` runs the parts that need no person: both consumers' Jest and hosted e2e suites, and the stdio and SDK checks. The Cloud, chained-host and eval steps below stay manual.

| Mode | Consumers | editor-cms chains to | Runs on |
|---|---|---|---|
| `release` | Tags of their npm `latest` releases | the mcp-dev in its lockfile, so only the SDK changes | PRs from `release/*` into `main`, nightly on `dev`, PRs that change this harness |
| `feature` | Any branch or tag you pick | mcp-dev built from the dev-cms branch in the same run | Manually, from the Actions tab |

Every repo is pinned to a commit once per run, and each suite gets its own runner, Umbraco and empty database. The SQL Server image and .NET SDK are pinned in `ci/versions.json`: bump them there, and add an entry when a consumer moves to a new target framework.

A suite that fails is rerun on fresh runners with the new and the released SDK. The `Consumer Smoke` job reports:

| Verdict | Meaning | Result |
|---|---|---|
| `regression` | Fails twice with the new SDK, passes with the released one | red |
| `inconclusive` | Fails with the released SDK too, or never got as far as testing | red |
| `flaky` | Failed, then passed on a fresh runner | green, listed in the summary |

The scaffold job is informational: a new project resolves the latest of every dependency, so it can break without a change here.

## Prerequisites

- **Node:** within the SDK's `engines` range. The script refuses to run on anything older.
- **`npm ci` in this repo.** The checkers load `@cfworker/json-schema` from its `node_modules`.
- **.NET 10, and SQL Server.** The local `sql` Docker container works. The connection string is taken from `TEST_SQL_CONNECTION_STRING` in this repo's `.env`, or from `SMOKE_SQL_CONNECTION_STRING`. Without it, the sites fall back to SQLite, which can't handle the full suites (`database table is locked` errors, token 500s, hook timeouts).
- **Local checkouts** of both consumers. Defaults are `~/Projects/umbraco-mcp-dev-cms` and `~/Projects/umbraco-mcp-editor-cms`; override with `DEV_CMS_REPO` / `EDITOR_CMS_REPO`. The worktrees are cut from `origin/dev` (override with `CONSUMER_REF`).
- **For the hosted part:** `npx wrangler login`, plus a browser where you can sign in to the Cloud test site.

## 1. Packages and consumers

```bash
V=1.0.0-beta.48            # the version you're about to release
npm run smoke -- pack      --version $V   # build + npm pack; checks no file: deps, bins present, versions
npm run smoke -- consumers --version $V   # dev-cms + editor-cms on the tarballs, one SDK copy each
npm run smoke -- scaffold  --version $V   # create-umbraco-mcp-server → build → --list-tools
```

editor-cms chains to dev-cms. The `consumers` stage builds dev-cms on the new SDK, packs it, and installs that tarball into editor-cms with `overrides`. The combination under test is therefore the one that will ship, with a single SDK copy. Two copies would give the chained servers separate singletons.

Everything lands in `~/Projects/mcp-smoke/<version>-smoke.<n>/`. To smoke a fix, commit it and run `--n 2`. This produces fresh tarball versions, so npm's cache can't hand back the old ones.

## 2. Umbraco sites

```bash
npm run smoke -- umbraco --version $V
```

This bootstraps each consumer's own demo site. That site registers the consumer's hosted OAuth client and seeds the content its tests expect:

| Consumer | Ports (https / http) | Database |
|---|---|---|
| dev-cms | 44491 / 56572 | `umbraco-mcp-smoke-dev-cms` |
| editor-cms | 44591 / 56672 | `umbraco-mcp-smoke-editor-cms` |

The stage prints the commands that start each site and create its API user. editor-cms also gets a publish-root-content step. Umbraco's unattended install creates the database itself.

## 3. Gate

Start this run's sites first. A site still running from an earlier smoke run answers on the same ports, but its index folders are in another directory, so the consumers' path-normalised snapshots fail. The gate warns when it sees one.

```bash
npm run smoke -- gate --version $V
```

The gate runs each consumer's unit/integration suite and hosted e2e suite against its smoke site. Evals run too when `ANTHROPIC_API_KEY` or `SMOKE_EVALS=1` is set. Logs are written to the smoke root as `gate-*.log`.

`PASS*` means the only failures were snapshots that differ by the smoke site's port. For example, dev-cms's media-URL snapshots record `localhost:44391`. That isn't an SDK change.

When something fails:

```bash
npm run smoke -- baseline     --version $V   # unmodified consumers on the SDK their lockfile pins
npm run smoke -- rerun-failed --version $V   # the failing files on smoke AND baseline, same site
```

If a file also fails on the baseline, the cause is the environment or the test, not the release. Rerun a file that fails on only one side a couple of times before believing it.

## 4. Stdio and CLI spot checks

```bash
S=~/Projects/mcp-smoke/$V-smoke.1
npm run smoke:stdio -- $S/dev-cms --min-tools 400 \
  --env NODE_TLS_REJECT_UNAUTHORIZED=0 --env UMBRACO_BASE_URL=https://localhost:44491 \
  --call get-server-information '{}' --call get-document-root '{}' \
  --expect-error get-script-by-path '{"path":"../../server/status"}'
npm run smoke:stdio -- $S/editor-cms --env NODE_TLS_REJECT_UNAUTHORIZED=0 \
  --env UMBRACO_BASE_URL=https://localhost:44591 --call list-document-types '{}'
```

`stdio-check` flags any stdout line that isn't JSON-RPC, and it validates every `structuredContent` against the tool's `outputSchema`. Options:

| Option | What it's for |
|---|---|
| `--print-tools` | Lists the tool names. |
| `--env UMBRACO_DRY_RUN=true` | Checks dry-run. |
| `--elicitation ignore` | Leaves confirmation prompts unanswered, to check the confirmation timeout. Raise `--call-timeout-ms` above the MCP request timeout of 60 s. |
| `--server-arg <flag>` | Passes a CLI flag to the server, for example `--umbraco-readonly`. |

For the URL-path guard, use a free-text path parameter such as `get-script-by-path`. A GUID field such as `id` is rejected by schema validation before the request is built.

### Targeted checks

Some SDK behaviour isn't reached by the consumers' own code. These checks exercise it directly:

```bash
# Token cache (single-flight, Bearer-challenge resend) and resolveMediaTypeId
NODE_TLS_REJECT_UNAUTHORIZED=0 npm run smoke:sdk -- $S/dev-cms https://localhost:44491

# The new startup version check and chained readonly, through the fresh scaffold.
# Point the scaffold's chained "cms" server at the smoke dev-cms build first
# (src/config/mcp-servers.ts: command process.execPath, args [<dev-cms>/dist/index.js]), then rebuild.
npm run smoke:stdio -- $S/fresh/smoke-mcp --env UMBRACO_BASE_URL=https://localhost:44491 \
  --env UMBRACO_CLIENT_ID=umbraco-back-office-mcp --env UMBRACO_CLIENT_SECRET=1234567890 \
  --env NODE_TLS_REJECT_UNAUTHORIZED=0 --server-arg --umbraco-readonly --print-tools
```

The admin-config cap on consent needs a local Worker with a restrictive config, for example `npx wrangler dev --port 8787 --var UMBRACO_TOOL_MODES:system --var UMBRACO_READONLY:true …`. Run `npm run smoke:hosted -- http://127.0.0.1:8787/mcp` against it, ask for more on the consent screen, and check that the granted tool list stays within the config.

The CLI has to be driven by hand: `--list-tools`, `--describe-tool`, `--call <tool> --call-args '<json>'`, `--umbraco-readonly`, and `UMBRACO_EXPECTED_MAJOR=<other>` for the version-mismatch warning. `NODE_TLS_REJECT_UNAUTHORIZED=0` must be in the process environment, because a `.env` file doesn't apply it.

## 5. Hosted on Umbraco Cloud

```bash
npm run smoke -- hosted --version $V
```

This deploys `mcp-smoke-dev-cms` and `mcp-smoke-editor-cms` to the Cloudflare account `wrangler` is logged into. Each Worker gets its own KV namespace and `COOKIE_ENCRYPTION_KEY`, configured like the production Workers (`umbraco-cloud-hosted-mcp` terraform). The Worker names are fixed, so their URLs stay the same between releases.

**One-off per Cloud test site.** The site's OAuth clients only accept the official `*.mcp.umbraco.ai` callbacks, so someone with access to the site must allow the Worker callbacks the stage prints, for example:

```
umbraco-cms-developer-mcp-hosted   https://mcp-smoke-dev-cms.<subdomain>.workers.dev/callback/mcp-test-v18
umbraco-cms-editor-mcp-hosted      https://mcp-smoke-editor-cms.<subdomain>.workers.dev/callback/mcp-test-v18
```

Until that's done, sign-in fails with `ID2043` (invalid redirect URI).

Then run the checks for each Worker:

```bash
D=https://mcp-smoke-dev-cms.<subdomain>.workers.dev/at/mcp-test-v18.euwest01/mcp
npm run smoke:hosted -- $D --min-tools 50 --save a --call get-server-information '{}'
# open the printed authorize URL, approve consent, sign in to Umbraco
npm run smoke:hosted -- $D --cross a --call get-user-current '{}'
# second sign-in: tick "Read-only mode" on consent; expect fewer tools,
# and sign-in a's MCP session must refuse b's token (session binding)
```

The second run has no `--save`, so it ends with the code-replay check: the authorization code is presented a second time and must be refused. `@cloudflare/workers-oauth-provider` 0.8 and later also revokes that whole sign-in when this happens, which is why the check runs last and is skipped for a sign-in kept with `--save`.

Leave the consent screen as it loads unless a step says otherwise. Ticking a mode narrows the tool list, and `--min-tools` then fails.

**The sign-in is always done by a person.** It's a real Umbraco ID login.

To check re-auth when the Umbraco session is gone, delete that sign-in's `umbraco_token_v2:*` entry from the Worker's KV namespace (`wrangler kv key list/delete --remote`). The next MCP call must return `401 invalid_token` "Umbraco sign-in expired".

Tokens are kept in `~/Projects/mcp-smoke/.hosted-state/` (mode 600) and are never printed. Delete the Workers and their KV with `npm run smoke -- hosted-teardown`.

## 6. Chained host on Umbraco Cloud

This checks the setup a partner builds on `@umbraco-cms/mcp-hosted` (Umbraco-CMS-MCP-Editor#485): a new MCP that proxies the Editor MCP, which chains mcp-dev in-process.

```
client → chained host (own tool host-ping)
       → Editor MCP, proxied (registerChainedTools, tools named editor--*)
       → mcp-dev, in-process "cms" (registerCmsChainedServer) → Umbraco
```

The host is in `chained-host/`. It's built from this run's tarballs (SDK, hosted, mcp-dev) and the smoke editor-cms build. The stage deploys it **in place of the editor Worker** (same name, KV and cookie key), so the Cloud test site's allowed callback works. Run it after the editor's hosted checks.

The Editor must export `registerCmsChainedServer` from `./collections`. Until editor-cms `dev` has it, point `CHAINED_EDITOR_TARBALL` at an Editor build that does.

Run three sign-ins. Each one deploys the host, signs in with `hosted-check.mjs --save`, then runs `chained-check.mjs` on that sign-in:

```bash
H=~/Projects/mcp-smoke/$V-smoke.1/chained-host
URL=https://mcp-smoke-editor-cms.<subdomain>.workers.dev/at/mcp-test-v18.euwest01/mcp

# 1. Modes from the env only (UMBRACO_TOOL_MODES="host,content"), consent tool selection off.
npm run smoke -- chained-host --version $V
npm run smoke:hosted -- $URL --save chained --call host-ping '{}'     # nothing to tick
node scripts/smoke/chained-check.mjs chained --host-dir $H --editor-modes content --writes

# 2. Consent tool selection on. Tick Host and Umbraco Editor → Content Management → Content only.
npm run smoke -- chained-host --version $V --consent-selection on
npm run smoke:hosted -- $URL --save chained2 --call host-ping '{}'
node scripts/smoke/chained-check.mjs chained2 --host-dir $H --editor-modes content --editor-collections content --writes

# 3. Same deployment. Untick every mode and tick only Read-only mode.
npm run smoke:hosted -- $URL --save chained3 --call host-ping '{}'
node scripts/smoke/chained-check.mjs chained3 --host-dir $H --editor-modes content --readonly
```

`chained-check` computes the expected proxied tools from the Editor package installed in the host, and compares the live list **by name**. It then checks a proxied read. With `--writes`, it creates two pages named `smoke-chained-<time> …` at the content root and deletes them through the proxied tools, checking the page's state each time:

| Client | Expected |
|---|---|
| declines the confirmation | the prompt reaches the client, and the page stays |
| accepts the confirmation | the prompt reaches the client, and the page goes to the recycle bin |
| doesn't support elicitation | no prompt, and the page goes to the recycle bin (the host's own approval step is the consent) |

Pass `--umbraco-version <x.y.z>` (the Cloud site's version) when the modes include version-gated tools. Empty the test site's recycle bin from time to time.

On 1.3.0, sign-in 1 lists 0 Editor tools, and the decline and accept checks fail with `No connection established for request ID: in-process` (fixed in #581).

## Recording the result

Paste the gate summary, the stdio and hosted check results, and anything that only fails on one side into the release PR. List the changes consumers need for the bump; those become follow-up PRs on the consumers.
