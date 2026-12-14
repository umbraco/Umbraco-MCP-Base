# Published-package smoke test

A smoke test for the **published** Umbraco MCP npm packages: the thing customers actually run with `npx`.

The integration tests in each MCP repo run from source. The hosted health check in `Umbraco-Cloud-MCP-Infrastructure` covers the Cloudflare workers. This test covers the published tarball, which neither of those runs. It catches:
- a bundle that doesn't load;
- a broken `bin`;
- a missing `files` entry;
- a dependency that breaks on install;
- a dist-tag that points at the wrong Umbraco major.

For each target, it:

1. Runs `npx -y <package>@<version>` over stdio, in an empty temp dir.
2. Checks that the server reports exactly that version.
3. Lists the tools. It fails if fewer than `--min-tools` are registered, or if the probe tool is missing.
4. Calls the probe tool, a read-only listing with no arguments, against an Umbraco Cloud test site of the package's major. An empty listing passes, so the test sites need no content.
5. Fails if the server printed the SDK's `Version Mismatch` warning. That means the version runs against the wrong Umbraco major.

It is deterministic and read-only: no LLM is involved, and nothing is written to the test sites.

## How the MCP repos use it

`.github/workflows/smoke-published-mcp.yml` is a reusable workflow (`workflow_call`). Each MCP repo has a copy of [`caller/smoke-published.yml`](caller/smoke-published.yml) as `.github/workflows/smoke-published.yml`. Only the package name, the probe tool and the tool floor change from repo to repo:

| Repo | `package` | `probe-tool` | `min-tools` |
|---|---|---|---|
| Umbraco-CMS-MCP-Dev | `@umbraco-cms/mcp-dev` | `get-document-root` | 50 |
| Umbraco-CMS-MCP-Editor | `@umbraco-cms/mcp-editor` | `list-children` | 20 |
| Umbraco-Forms-MCP-Dev | `@umbraco-forms/mcp` | `list-forms` | 60 |
| Umbraco-Automate-MCP-Dev | `@umbraco-automate/mcp` | `list-catalogue-triggers` | 30 |
| Umbraco-Engage-MCP-Dev | `@umbraco-engage/mcp` | `get-persona-all` | 70 |

The probe tools are the same ones the hosted health check uses (`PRODUCT_PROBE_TOOLS` in the infra repo's `health-check/src/check.ts`), so both checks prove the same thing.

The `min-tools` floors are at most half of the lowest count the smoke test's API user saw on the v17/v18/v19 test sites on 14-12-2026:

| Package | Tools on 14-12-2026 (v17–v19) |
|---|---|
| mcp-dev | 109–112 |
| mcp-editor | 37–51 |
| Forms | 227–230 |
| Automate | 172–175 |
| Engage | 245–248 |

The counts depend on the API user. The CMS servers hide tool collections for sections the user can't access, so a read-only user in Content, Forms, Automate and Engage gets far fewer CMS tools than an admin: mcp-dev registers 381 tools for an admin. If you give the smoke user more sections, the counts go up and the floors still hold. Take sections away and you may need to lower the floors.

A floor catches a collection that silently fails to register, without tripping on normal growth.

### What runs when

- **After a release.** The caller listens for `release-tag` completing (`workflow_run`).
  - If that push tagged a new `v<version>`, it waits for that version to appear on npm, then tests it. The npm publish runs in Azure DevOps after the GitHub release, so the wait is needed.
  - If the version never appears within `wait-minutes` (default 45), the run fails. That also catches a broken publish.
  - A push that released nothing is a no-op.
  - `workflows: [release-tag]` matches the workflow's `name:`, not its file name. If your repo names it something else (Base names it `Tag release`), change the list to match, or the after-release run never starts and nothing reports it.
  - It doesn't use `on: release`, because `release-tag` creates releases with `GITHUB_TOKEN`, and events made with that token don't start other workflows.
- **Daily at 06:30 UTC.** It tests every `lts-<N>` / `sts-<N>` dist-tag, plus `latest`, plus the higher of `rc` / `beta` while it's ahead of `latest`. An `lts-<N>` or `sts-<N>` tag on a different major fails the run.
- **Manually,** with `workflow_dispatch`.

### Secrets

Each Umbraco major needs a test site with an API user. Its user group needs access to the Content, Forms, Automate and Engage sections; without the Automate section, its API returns 403. On the `mcp-test-v17/18/19` Cloud sites this is the `MCP smoke test` group: those four sections, all languages and documents, and only the Read permissions (documents, elements where the site has a Library, and each Engage area). Its API user is also called `MCP smoke test`, with client ID `umbraco-back-office-mcp-smoke-v<major>`.

Set these as repository secrets in each caller repo (Settings → Secrets and variables → Actions; push access is enough). The caller passes them on with `secrets: inherit`. Org secrets would work too, but they need an org admin.

The five MCP repos have them as of 14-12-2026:

```
SMOKE_BASE_URL_17    SMOKE_CLIENT_ID_17    SMOKE_CLIENT_SECRET_17
SMOKE_BASE_URL_18    SMOKE_CLIENT_ID_18    SMOKE_CLIENT_SECRET_18
SMOKE_BASE_URL_19    SMOKE_CLIENT_ID_19    SMOKE_CLIENT_SECRET_19
```

- If any of the three secrets for a major is missing, that major's targets **skip** (shown as a warning on the run), never pass.
- A new major needs its three secrets **and** three matching lines in the reusable workflow's `env:`.
- Cloud test sites hibernate. The 06:30 schedule runs after the hosted health check (06:00) has woken them.

## Running it locally

```bash
cd tests/published-smoke
npm ci
npm test                       # unit tests for the pure helpers (src/lib.mjs)

export SMOKE_BASE_URL_17=https://your-site SMOKE_CLIENT_ID_17=... SMOKE_CLIENT_SECRET_17=...
node src/run.mjs --package @umbraco-cms/mcp-dev --probe-tool get-document-root --min-tools 50
node src/run.mjs --package @umbraco-forms/mcp --probe-tool list-forms --channels lts-17
node src/run.mjs --package @umbraco-forms/mcp --probe-tool list-forms --version 19.0.0   # one exact version
```

For a local site on `https://localhost` with a self-signed certificate, also set `SMOKE_NODE_TLS_REJECT_UNAUTHORIZED=0`. The runner passes it only to the MCP server process. The SDK refuses it for a remote site.

The exit code is 0 when nothing failed (skips are listed, not hidden), and 1 when a target failed.
