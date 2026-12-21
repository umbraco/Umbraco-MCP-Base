/**
 * Full E2E test for the create-mcp-server CLI flow:
 *   create → init → start Umbraco → health check → API user creation → verify
 *
 * Requires:
 *   - TEST_SQL_CONNECTION_STRING env var (server-level, e.g. "Server=localhost,1433;User Id=sa;Password=xxx;TrustServerCertificate=True")
 *   - PSW CLI installed (dotnet tool install -g PackageScriptWriter.Cli)
 *   - .NET 10+
 *
 * Run: TEST_SQL_CONNECTION_STRING="..." npm run test:e2e -w packages/create-mcp-server
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Connection, Request, type ConnectionConfiguration } from "tedious";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Allow self-signed certs for localhost Umbraco
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

// Umbraco version to install. Override with TEST_UMBRACO_VERSION env var.
// By default, fetches the latest stable (non-prerelease) version from NuGet.
import { getLatestStableVersion } from "../../src/init/nuget-versions.js";
import { docsUiCandidates } from "../../src/discover/api-spec-conventions.js";

const resolvedVersion = process.env.TEST_UMBRACO_VERSION || await getLatestStableVersion();
if (resolvedVersion) console.log(`[new-instance-e2e] Using Umbraco ${resolvedVersion} (latest stable)`);
const UMBRACO_VERSION = resolvedVersion;

const BASE_CONNECTION_STRING = getBaseConnectionString();
const DB_NAME = `umbraco_e2e_${randomUUID().slice(0, 8)}`;

function getBaseConnectionString(): string {
  const raw = process.env.TEST_SQL_CONNECTION_STRING ?? "";
  // Strip any Database= part to get the server-level connection string
  return raw
    .split(";")
    .filter((part) => !part.trim().toLowerCase().startsWith("database="))
    .join(";");
}

function buildConnectionString(dbName?: string): string {
  if (dbName) {
    return `${BASE_CONNECTION_STRING};Database=${dbName}`;
  }
  return BASE_CONNECTION_STRING;
}

/**
 * Parse a SQL Server connection string into tedious config.
 */
function parseTediousConfig(connStr: string) {
  const parts = new Map<string, string>();
  for (const segment of connStr.split(";")) {
    const eqIdx = segment.indexOf("=");
    if (eqIdx === -1) continue;
    const key = segment.slice(0, eqIdx).trim().toLowerCase();
    const value = segment.slice(eqIdx + 1).trim();
    parts.set(key, value);
  }

  const serverRaw = parts.get("server") ?? "localhost";
  const [host, portStr] = serverRaw.includes(",")
    ? serverRaw.split(",")
    : [serverRaw, "1433"];

  const config: ConnectionConfiguration = {
    server: host,
    options: {
      port: parseInt(portStr, 10),
      encrypt: false,
      trustServerCertificate:
        parts.get("trustservercertificate")?.toLowerCase() === "true",
      database: parts.get("database") ?? "master",
    },
  };

  if (parts.get("user id")) {
    config.authentication = {
      type: "default",
      options: {
        userName: parts.get("user id"),
        password: parts.get("password") ?? "",
      },
    };
  }

  return config;
}

function execSql(connStr: string, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const config = parseTediousConfig(connStr);
    const connection = new Connection(config);

    connection.on("connect", (err) => {
      if (err) return reject(err);
      const request = new Request(sql, (reqErr) => {
        connection.close();
        if (reqErr) return reject(reqErr);
        resolve();
      });
      connection.execSql(request);
    });

    connection.connect();
  });
}

// ─── Skip guard ──────────────────────────────────────────────────────────────
const SKIP =
  !process.env.TEST_SQL_CONNECTION_STRING ||
  process.env.TEST_SQL_CONNECTION_STRING.includes("{changt-this}");

const describeOrSkip = SKIP ? describe.skip : describe;

describeOrSkip("new-instance E2E", () => {
  let tempDir: string;
  let projectDir: string;
  let instanceDir: string;
  let umbracoProcess: ChildProcess | undefined;
  let baseUrl: string;

  // ── Setup: create temp dir & database ────────────────────────────────────
  beforeAll(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-e2e-"));
    projectDir = path.join(tempDir, "test-project");

    console.log(`[new-instance-e2e] Temp dir: ${tempDir}`);
    console.log(`[new-instance-e2e] DB name: ${DB_NAME}`);

    // Create the test database
    await execSql(
      buildConnectionString(),
      `CREATE DATABASE [${DB_NAME}]`,
    );
    console.log(`[new-instance-e2e] Database created: ${DB_NAME}`);
  }, 60_000);

  // ── Teardown: kill Umbraco, drop database, remove temp dir ───────────────
  // Set KEEP_E2E_ASSETS=true to preserve the project for skill E2E reuse
  afterAll(async () => {
    if (process.env.KEEP_E2E_ASSETS === "true" && baseUrl) {
      // Save snapshots of key files for revert
      const snapshotDir = path.join(projectDir, ".e2e-snapshots");
      fs.mkdirSync(snapshotDir, { recursive: true });
      for (const file of ["src/index.ts", "src/collections.ts"]) {
        const src = path.join(projectDir, file);
        const dest = path.join(snapshotDir, file.replace(/\//g, "_"));
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, dest);
        }
      }

      // Write manifest so skill-e2e.test.ts can reuse this project
      const manifestPath = path.join(os.tmpdir(), "mcp-e2e-manifest.json");
      fs.writeFileSync(manifestPath, JSON.stringify({
        projectDir,
        instanceDir,
        baseUrl,
        dbName: DB_NAME,
        umbracoProcessPid: umbracoProcess?.pid,
      }, null, 2));
      console.log(`[new-instance-e2e] Assets preserved — manifest: ${manifestPath}`);
      console.log(`[new-instance-e2e] Project: ${projectDir}`);
      console.log(`[new-instance-e2e] Umbraco: ${baseUrl} (PID ${umbracoProcess?.pid})`);
      console.log(`[new-instance-e2e] To clean up: kill ${umbracoProcess?.pid} && rm -rf ${tempDir}`);
      return; // Don't clean up
    }

    if (umbracoProcess) {
      console.log("[new-instance-e2e] Stopping Umbraco...");
      umbracoProcess.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 3000));
      if (!umbracoProcess.killed) {
        umbracoProcess.kill("SIGKILL");
      }
    }

    try {
      await execSql(
        buildConnectionString(),
        `ALTER DATABASE [${DB_NAME}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB_NAME}]`,
      );
      console.log(`[new-instance-e2e] Database dropped: ${DB_NAME}`);
    } catch (err) {
      console.warn(`[new-instance-e2e] Failed to drop database: ${err}`);
    }

    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      console.log(`[new-instance-e2e] Temp dir cleaned up`);
    } catch {
      // Ignore cleanup errors
    }
  }, 30_000);

  // ── Step 1: Scaffold ────────────────────────────────────────────────────
  test("Step 1: create — scaffolds project", () => {
    // Run the built CLI binary (not source) because scaffoldProject uses __dirname
    // to find dist/template/ which doesn't work when imported from ts-jest source
    const cliBin = path.resolve(__dirname, "../../dist/index.js");
    execFileSync("node", [cliBin, "test-project"], {
      cwd: tempDir,
      encoding: "utf-8",
      timeout: 30_000,
      stdio: "inherit",
    });

    // Verify key files exist
    expect(fs.existsSync(path.join(projectDir, "package.json"))).toBe(true);
    expect(
      fs.existsSync(path.join(projectDir, "umbraco", "ProgramSnippet.cs")),
    ).toBe(true);
    expect(fs.existsSync(path.join(projectDir, ".env.example"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "src", "index.ts"))).toBe(true);

    // Verify package.json has correct name
    const pkg = JSON.parse(
      fs.readFileSync(path.join(projectDir, "package.json"), "utf-8"),
    );
    expect(pkg.name).toBe("test-project");

    // Rewrite SDK/hosted deps to use monorepo file: references
    // (the scaffold writes the current package version which may not be published yet)
    const monorepoRoot = path.resolve(__dirname, "../../../..");
    if (pkg.dependencies?.["@umbraco-cms/mcp-server-sdk"]) {
      pkg.dependencies["@umbraco-cms/mcp-server-sdk"] = `file:${path.join(monorepoRoot, "packages/mcp-server-sdk")}`;
    }
    if (pkg.dependencies?.["@umbraco-cms/mcp-hosted"]) {
      pkg.dependencies["@umbraco-cms/mcp-hosted"] = `file:${path.join(monorepoRoot, "packages/hosted-mcp")}`;
    }
    fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

    // Force npm to copy file: deps instead of symlinking. Without this, file: refs
    // symlink back to the monorepo, so SDK type imports (e.g. `import { ZodRawShape } from "zod"`)
    // resolve against the workspace's zod, while consumer code resolves against the scaffold's zod.
    // Different minor versions then trigger zod 4.4's _zod.version stamp mismatch and tsc fails.
    // install-links makes file: deps install as full copies (matching real-npm behavior).
    fs.writeFileSync(path.join(projectDir, ".npmrc"), "install-links=true\n");

    console.log("[new-instance-e2e] Step 1 passed: project scaffolded");
  });

  // ── Step 2: Init — create Umbraco instance ──────────────────────────────
  test("Step 2: init — creates Umbraco instance with correct config", async () => {
    const { setupInstance } = await import("../../src/init/setup-instance.js");

    instanceDir = path.join(projectDir, "demo-site");

    await setupInstance({
      packageName: "Umbraco.Forms",
      instanceDir,
      projectDir,
      connectionString: buildConnectionString(DB_NAME),
      umbracoVersion: UMBRACO_VERSION,
    });

    // Verify appsettings.local.json has connection string (gitignored)
    const localSettings = JSON.parse(
      fs.readFileSync(path.join(instanceDir, "appsettings.local.json"), "utf-8"),
    );
    expect(localSettings.ConnectionStrings).toBeDefined();
    expect(localSettings.ConnectionStrings.umbracoDbDSN).toContain(DB_NAME);
    expect(localSettings.ConnectionStrings.umbracoDbDSN_ProviderName).toBe(
      "Microsoft.Data.SqlClient",
    );

    // Verify appsettings.Development.json has unattended install config
    const devSettings = JSON.parse(
      fs.readFileSync(
        path.join(instanceDir, "appsettings.Development.json"),
        "utf-8",
      ),
    );
    expect(devSettings.Umbraco.CMS.Unattended.InstallUnattended).toBe(true);
    expect(devSettings.Umbraco.CMS.Unattended.UnattendedUserEmail).toBe(
      "admin@test.com",
    );

    // Verify the hosted Worker's OAuth client was configured for
    // Umbraco.Mcp.HostedAuth (registered via installed package, not a composer)
    expect(devSettings.HostedMcp).toEqual({
      Mode: "SelfHosted",
      Clients: [{ ClientId: "umbraco-back-office-hosted-mcp", Origins: [] }],
    });

    // Verify Program.cs was patched with both snippets
    const programCs = fs.readFileSync(
      path.join(instanceDir, "Program.cs"),
      "utf-8",
    );
    expect(programCs).toContain("appsettings.local.json");
    expect(programCs).toContain("DisableTransportSecurityRequirement");

    // Verify dotnet build succeeds
    console.log("[new-instance-e2e] Building Umbraco instance...");
    execFileSync("dotnet", ["build"], {
      cwd: instanceDir,
      encoding: "utf-8",
      timeout: 180_000,
      stdio: "inherit",
    });

    console.log("[new-instance-e2e] Step 2 passed: instance created with correct config");
  }, 300_000);

  // Ready = runtime level "Run" AND the API docs UI is served. The docs UI
  // alone is not enough: it answers while package migrations (Forms, starter
  // kit) are still running; hitting the instance then gets 503s, and killing
  // it mid-migration for the restart below can leave the DB half migrated
  // (seen as a SQL deadlock + "Unattended upgrade failed").
  async function isUmbracoReady(url: string): Promise<boolean> {
    try {
      const status = await fetch(`${url}/umbraco/management/api/v1/server/status`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!status.ok || !(await status.text()).includes("Run")) return false;
      // Probe the API docs UI: /umbraco/openapi/ on Umbraco 18+, /umbraco/swagger/ on ≤17.
      for (const uiUrl of docsUiCandidates(url)) {
        const resp = await fetch(uiUrl, { signal: AbortSignal.timeout(5_000) });
        if (resp.ok) return true;
      }
    } catch {
      // Not ready yet
    }
    return false;
  }

  // ── Step 3: Start Umbraco and wait for healthy ──────────────────────────
  test("Step 3: start Umbraco and wait for healthy", async () => {
    console.log("[new-instance-e2e] Starting Umbraco...");

    umbracoProcess = spawn(
      "dotnet",
      ["run", "--no-build"],
      {
        cwd: instanceDir,
        env: {
          ...process.env,
          ASPNETCORE_ENVIRONMENT: "Development",
          // Use random ports in CI to avoid address-in-use conflicts
          ...(process.env.CI ? { ASPNETCORE_URLS: "http://localhost:0;https://localhost:0" } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    // Capture the actual listening URL from stdout
    let detectedUrl: string | undefined;

    // Only log important Umbraco output to avoid truncation from verbose SQL migration logs
    const importantPatterns = /Now listening|Application started|unattended|error|Error|WARN|fail|McpOAuth|Skipped/i;

    umbracoProcess.stdout?.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line && importantPatterns.test(line)) {
        console.log(`[Umbraco] ${line}`);
      }

      // Parse "Now listening on: http://localhost:XXXX"
      const match = line.match(/Now listening on: (http:\/\/localhost:\d+)/);
      if (match && !detectedUrl) {
        detectedUrl = match[1];
        console.log(`[new-instance-e2e] Detected HTTP URL: ${detectedUrl}`);
      }
    });
    umbracoProcess.stderr?.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim();
      if (line) console.log(`[Umbraco:err] ${line}`);
    });

    umbracoProcess.on("exit", (code) => {
      console.log(`[Umbraco] Process exited with code ${code}`);
    });

    // Wait for Umbraco to become healthy (poll until we detect a URL + swagger responds)
    const maxWait = 240_000; // 4 minutes (unattended install can be slow)
    const pollInterval = 3_000;
    const start = Date.now();

    let healthy = false;
    while (Date.now() - start < maxWait) {
      // Check if process died
      if (umbracoProcess.exitCode !== null) {
        console.log(`[new-instance-e2e] Umbraco process died with code ${umbracoProcess.exitCode}`);
        break;
      }

      // Need to detect the URL first
      if (!detectedUrl) {
        await new Promise((r) => setTimeout(r, pollInterval));
        continue;
      }

      if (await isUmbracoReady(detectedUrl)) {
        healthy = true;
        baseUrl = detectedUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, pollInterval));
    }

    expect(healthy).toBe(true);
    console.log(
      `[new-instance-e2e] Step 3 passed: Umbraco healthy at ${baseUrl} (${Math.round((Date.now() - start) / 1000)}s)`,
    );

    // WORKAROUND: OAuth clients are not reliably registered after the
    // unattended install's first boot (Umbraco-CMS#22356, first seen on
    // 17.3). The upstream issue is closed, but removing this restart in #562
    // made Step 4 fail intermittently on Umbraco 19 with "invalid_client"
    // (dev run 50686351551) — so it stays until that's shown to be fixed
    // across many runs, not one green PR.
    console.log("[new-instance-e2e] Restarting Umbraco for OAuth client registration...");
    umbracoProcess.kill();
    await new Promise((r) => setTimeout(r, 2000));

    detectedUrl = undefined;
    umbracoProcess = spawn(
      "dotnet",
      ["run", "--no-build"],
      {
        cwd: instanceDir,
        env: {
          ...process.env,
          ASPNETCORE_ENVIRONMENT: "Development",
          ...(process.env.CI ? { ASPNETCORE_URLS: "http://localhost:0;https://localhost:0" } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    umbracoProcess.stdout?.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim();
      const urlMatch = line.match(/Now listening on: (http:\/\/localhost:\d+)/);
      if (urlMatch && !detectedUrl) {
        detectedUrl = urlMatch[1];
        console.log(`[new-instance-e2e] Restarted on: ${detectedUrl}`);
      }
    });
    umbracoProcess.stderr?.on("data", () => {});

    // Wait for restart with the same readiness check as above. (This used to
    // poll a hardcoded /umbraco/swagger/, which never answers on 18+, so it
    // silently burned its full 120s timeout on every run.)
    const restartStart = Date.now();
    let restarted = false;
    while (!restarted && Date.now() - restartStart < 120_000) {
      if (umbracoProcess.exitCode !== null) {
        console.log(`[new-instance-e2e] Restarted Umbraco died with code ${umbracoProcess.exitCode}`);
        break;
      }
      if (detectedUrl && (await isUmbracoReady(detectedUrl))) {
        restarted = true;
        baseUrl = detectedUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    expect(restarted).toBe(true);
    console.log(
      `[new-instance-e2e] Umbraco restarted at ${baseUrl} (${Math.round((Date.now() - restartStart) / 1000)}s)`,
    );
  }, 300_000);

  // ── Step 4: Check API user creation ─────────────────────────────────────
  test("Step 4: discover — API user creation works", async () => {
    const { checkApiUser } = await import("../../src/discover/check-api-user.js");

    const result = await checkApiUser(baseUrl);

    console.log("[new-instance-e2e] API user result:", result);

    expect(result.authenticated).toBe(true);
    if (result.created) {
      console.log("[new-instance-e2e] API user was auto-created");
    } else {
      console.log("[new-instance-e2e] API user already existed");
    }

    console.log("[new-instance-e2e] Step 4 passed: API user authenticated");
  }, 30_000);

  // ── Step 5: Verify API user with direct token request ───────────────────
  let accessToken: string;

  test("Step 5: verify API user can get access token", async () => {
    const tokenUrl = `${baseUrl}/umbraco/management/api/v1/security/back-office/token`;

    const response = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: "umbraco-back-office-mcp",
        client_secret: "1234567890",
      }),
      signal: AbortSignal.timeout(10_000),
    });

    expect(response.ok).toBe(true);

    const data = (await response.json()) as { access_token?: string };
    expect(data.access_token).toBeDefined();
    expect(typeof data.access_token).toBe("string");
    accessToken = data.access_token!;

    console.log("[new-instance-e2e] Step 5 passed: API user token obtained");
  }, 15_000);

  // ── Step 5b: Verify API user exists in Umbraco user list ────────────────
  test("Step 5b: verify API user exists via management API", async () => {
    // Use the token from step 5 to query the current user endpoint
    const currentUserUrl = `${baseUrl}/umbraco/management/api/v1/user/current`;

    const response = await fetch(currentUserUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });

    expect(response.ok).toBe(true);

    const user = (await response.json()) as {
      name?: string;
      email?: string;
      isAdmin?: boolean;
      kind?: string;
    };

    expect(user.name).toBe("MCP API User");
    expect(user.email).toBe("mcp-api@localhost");
    expect(user.isAdmin).toBe(true);

    console.log(`[new-instance-e2e] Step 5b passed: API user verified — ${user.name} (${user.email})`);
  }, 15_000);

  // ── Step 6: Discover APIs and produce .discover.json ──────────────────
  test("Step 6: discover — swagger discovery and .discover.json", async () => {
    const { discoverSwaggerEndpoints } = await import("../../src/discover/discover-swagger.js");
    const { analyzeApi } = await import("../../src/discover/analyze-api.js");
    const { groupsToCollectionNames, groupsToCollectionTags } = await import("../../src/discover/suggest-modes.js");
    const { updateEnvBaseUrl, updateEnvVar } = await import("../../src/discover/index.js");

    // Discover swagger endpoints from the running instance
    const endpoints = await discoverSwaggerEndpoints(baseUrl);
    expect(endpoints.length).toBeGreaterThan(0);
    console.log(`[new-instance-e2e] Found ${endpoints.length} API(s): ${endpoints.map((e) => e.name).join(", ")}`);

    // Verify Forms API was discovered (we installed Umbraco.Forms)
    const formsApi = endpoints.find((e) =>
      e.name.toLowerCase().includes("forms"),
    );
    expect(formsApi).toBeDefined();
    console.log(`[new-instance-e2e] Forms API found: ${formsApi!.name}`);

    // Pick the core Umbraco Management API (not Forms/Commerce management APIs)
    const managementApi = endpoints.find((e) =>
      e.name === "Umbraco Management API",
    ) ?? endpoints.find((e) =>
      e.name.toLowerCase() === "umbraco management api",
    ) ?? endpoints[0];

    // Analyze the API
    const analysis = await analyzeApi(managementApi.url);
    expect(analysis.groups.length).toBeGreaterThan(0);
    expect(analysis.totalOperations).toBeGreaterThan(0);
    console.log(`[new-instance-e2e] API: ${analysis.title} — ${analysis.groups.length} groups, ${analysis.totalOperations} operations`);

    // Update .env with base URL and credentials (as discover + init would)
    updateEnvBaseUrl(projectDir, baseUrl);
    updateEnvVar(projectDir, "UMBRACO_CLIENT_ID", "umbraco-back-office-mcp");
    updateEnvVar(projectDir, "UMBRACO_CLIENT_SECRET", "1234567890");

    // Write .discover.json manifest (as discover does at step 14)
    const manifest = {
      apiName: analysis.title,
      swaggerUrl: managementApi.url,
      baseUrl,
      collections: groupsToCollectionNames(analysis.groups),
      collectionTags: groupsToCollectionTags(analysis.groups),
    };

    const manifestPath = path.join(projectDir, ".discover.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

    // Verify .discover.json exists and has expected structure
    expect(fs.existsSync(manifestPath)).toBe(true);

    const written = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    expect(written.apiName).toBeDefined();
    // Umbraco 18+ exposes specs at /umbraco/openapi/{name}.json; ≤17 at /umbraco/swagger/.
    expect(written.swaggerUrl).toMatch(/\/umbraco\/(openapi|swagger)\//);
    expect(written.baseUrl).toBe(baseUrl);
    expect(Array.isArray(written.collections)).toBe(true);
    expect(written.collections.length).toBeGreaterThan(0);

    // Verify .env was updated
    const envContent = fs.readFileSync(path.join(projectDir, ".env"), "utf-8");
    expect(envContent).toContain(`UMBRACO_BASE_URL=${baseUrl}`);

    console.log(`[new-instance-e2e] Step 6 passed: .discover.json written with ${written.collections.length} collections`);
  }, 30_000);

  // ── Step 7: Health check function works ─────────────────────────────────
  test("Step 7: health check reports healthy", async () => {
    const { checkHealth } = await import("../../src/discover/health-check.js");

    const result = await checkHealth(baseUrl);
    expect(result.healthy).toBe(true);

    console.log("[new-instance-e2e] Step 7 passed: health check reports healthy");
  }, 15_000);

  // ── Step 8: Generate API client from discovered API ──────────────────────
  test("Step 8: generate API client from running instance", async () => {
    const { generateClient } = await import("../../src/discover/generate-client.js");
    const { configureOpenApi } = await import("../../src/init/configure-openapi.js");
    const { discoverSwaggerEndpoints } = await import("../../src/discover/discover-swagger.js");

    // Find the management API swagger URL
    const endpoints = await discoverSwaggerEndpoints(baseUrl);
    const managementApi = endpoints.find((e) =>
      e.name.toLowerCase().includes("management"),
    ) ?? endpoints[0];

    // Configure orval.config.ts to point at the live swagger URL
    configureOpenApi(projectDir, managementApi.url, managementApi.name);

    // Generate client (this also runs npm install if node_modules missing)
    console.log("[new-instance-e2e] Generating API client...");
    const result = generateClient(projectDir);

    expect(result.success).toBe(true);
    console.log("[new-instance-e2e] Step 8 passed: API client generated");
  }, 180_000);

  // ── Step 9: TypeScript compile on scaffolded project ────────────────────
  test("Step 9: scaffolded project TypeScript compiles cleanly", () => {
    console.log("[new-instance-e2e] Running TypeScript compile check...");
    // Exclude worker.ts and client-fetch.ts — they import from @umbraco-cms/mcp-hosted
    // which via file: refs causes duplicate @modelcontextprotocol/sdk types.
    // Worker compilation is verified by Step 12 (wrangler build + start).
    const tsconfig = JSON.parse(fs.readFileSync(path.join(projectDir, "tsconfig.json"), "utf-8"));
    tsconfig.exclude = [...(tsconfig.exclude || []), "src/worker.ts", "src/umbraco-api/api/client-fetch.ts"];
    fs.writeFileSync(path.join(projectDir, "tsconfig.e2e.json"), JSON.stringify(tsconfig, null, 2));
    execFileSync("npx", ["tsc", "--noEmit", "-p", "tsconfig.e2e.json"], {
      cwd: projectDir,
      encoding: "utf-8",
      timeout: 60_000,
      stdio: "inherit",
    });

    console.log("[new-instance-e2e] Step 9 passed: TypeScript compiles cleanly");
  }, 120_000);

  // ── Step 10: Run scaffolded project unit tests ──────────────────────────
  test("Step 10: scaffolded project unit tests pass", () => {
    // Run only config/mock tests, not the example integration tests which
    // need a specific API that doesn't exist on a vanilla Umbraco instance
    console.log("[new-instance-e2e] Running scaffolded project unit tests...");
    try {
      execFileSync(
        "node",
        ["--experimental-vm-modules", "node_modules/jest/bin/jest.js", "--testPathPatterns=src/config/__tests__", "--runInBand"],
        {
        cwd: projectDir,
        encoding: "utf-8",
        timeout: 120_000,
        stdio: "pipe",
        env: {
          ...process.env,
          NODE_TLS_REJECT_UNAUTHORIZED: "0",
        },
      });
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string };
      if (e.stdout) console.log("[test stdout]", e.stdout.slice(-3000));
      if (e.stderr) console.log("[test stderr]", e.stderr.slice(-3000));
      throw err;
    }

    console.log("[new-instance-e2e] Step 10 passed: unit tests pass");
  }, 180_000);

  // ── Step 10b: Integration test against real Umbraco ─────────────────────
  test("Step 10b: integration test works against real Umbraco (no MSW)", () => {
    // Write a simple integration test that calls the real Umbraco API.
    // This verifies:
    // 1. MSW doesn't intercept (USE_MOCK_API is not set)
    // 2. Self-signed cert handling works (undici override in jest.setup.ts)
    // 3. setupTestEnvironment() + real fetch works end-to-end
    const testDir = path.join(projectDir, "src/__tests__");
    fs.mkdirSync(testDir, { recursive: true });

    fs.writeFileSync(
      path.join(testDir, "real-api.test.ts"),
      `import { setupTestEnvironment } from "@umbraco-cms/mcp-server-sdk/testing";

describe("real API integration", () => {
  setupTestEnvironment();

  it("should fetch server info from real Umbraco", async () => {
    const baseUrl = process.env.UMBRACO_BASE_URL;
    expect(baseUrl).toBeDefined();

    // Get a token via client_credentials
    const tokenResp = await fetch(
      \`\${baseUrl}/umbraco/management/api/v1/security/back-office/token\`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: process.env.UMBRACO_CLIENT_ID!,
          client_secret: process.env.UMBRACO_CLIENT_SECRET!,
        }),
      },
    );
    expect(tokenResp.ok).toBe(true);
    const { access_token } = await tokenResp.json() as { access_token: string };

    // Call the server info endpoint
    const infoResp = await fetch(
      \`\${baseUrl}/umbraco/management/api/v1/server/information\`,
      { headers: { Authorization: \`Bearer \${access_token}\` } },
    );
    expect(infoResp.ok).toBe(true);
    const info = await infoResp.json() as { version: string };
    expect(info.version).toBeDefined();
  });
});
`,
    );

    console.log("[new-instance-e2e] Running integration test against real Umbraco...");
    try {
      execFileSync(
        "node",
        ["--experimental-vm-modules", "node_modules/jest/bin/jest.js", "--testPathPatterns=src/__tests__/real-api", "--runInBand"],
        {
          cwd: projectDir,
          encoding: "utf-8",
          timeout: 30_000,
          stdio: "pipe",
          env: {
            ...process.env,
            UMBRACO_BASE_URL: baseUrl,
            UMBRACO_CLIENT_ID: "umbraco-back-office-mcp",
            UMBRACO_CLIENT_SECRET: "1234567890",
            NODE_TLS_REJECT_UNAUTHORIZED: "0",
          },
        },
      );
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string };
      if (e.stdout) console.log("[test stdout]", e.stdout.slice(-3000));
      if (e.stderr) console.log("[test stderr]", e.stderr.slice(-3000));
      throw err;
    }

    console.log("[new-instance-e2e] Step 10b passed: integration test works against real Umbraco");
  }, 60_000);

  // ── Step 11: Real API call with generated client against running Umbraco ─
  test("Step 11: real Management API call succeeds", async () => {
    // Call the server information endpoint — this proves:
    // 1. The Umbraco instance is running and accessible
    // 2. The API user token works for Management API calls
    // 3. The API returns valid data
    const serverInfoUrl = `${baseUrl}/umbraco/management/api/v1/server/information`;

    const response = await fetch(serverInfoUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });

    expect(response.ok).toBe(true);

    const info = (await response.json()) as {
      version?: string;
      assemblyVersion?: string;
    };

    expect(info.version).toBeDefined();
    expect(typeof info.version).toBe("string");
    console.log(`[new-instance-e2e] Server version: ${info.version}`);

    // Also call a list endpoint to verify full API access with data
    const languageUrl = `${baseUrl}/umbraco/management/api/v1/language?skip=0&take=10`;

    const languageResponse = await fetch(languageUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });

    expect(languageResponse.ok).toBe(true);

    const languages = (await languageResponse.json()) as {
      total?: number;
      items?: unknown[];
    };

    expect(languages.total).toBeDefined();
    expect(languages.total).toBeGreaterThan(0); // At least the default language
    console.log(`[new-instance-e2e] Languages: ${languages.total}`);

    console.log("[new-instance-e2e] Step 11 passed: real API calls succeed");
  }, 15_000);

  // ── Step 12: Hosted worker starts and responds ──────────────────────────
  test("Step 12: hosted worker builds, starts and responds", async () => {
    // Write .dev.vars next to the e2e wrangler config (wrangler resolves it relative to config dir)
    fs.writeFileSync(
      path.join(projectDir, "tests/hosted-e2e/.dev.vars"),
      [
        `UMBRACO_BASE_URL=${baseUrl}`,
        `UMBRACO_SERVER_URL=${baseUrl}`,
        `UMBRACO_OAUTH_CLIENT_ID=umbraco-back-office-mcp`,
        `COOKIE_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`,
        `ENABLE_INFO_ENDPOINT=true`,
      ].join("\n"),
    );

    // Start worker using unstable_dev (wrangler builds src/worker.ts automatically)
    // Use absolute paths since CWD is the monorepo, not the scaffolded project
    const { unstable_dev } = await import("wrangler");
    const worker = await unstable_dev(
      path.join(projectDir, "src/worker.ts"),
      {
        config: path.join(projectDir, "tests/hosted-e2e/wrangler.e2e.toml"),
        experimental: { disableExperimentalWarning: true },
        vars: {
          UMBRACO_BASE_URL: baseUrl,
          UMBRACO_SERVER_URL: baseUrl,
          UMBRACO_OAUTH_CLIENT_ID: "umbraco-back-office-mcp",
          COOKIE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          ENABLE_INFO_ENDPOINT: "true",
        },
        logLevel: "error",
      },
    );

    try {
      const workerUrl = `http://${worker.address}:${worker.port}`;
      console.log(`[new-instance-e2e] Worker started at ${workerUrl}`);

      // Verify landing page loads
      const landing = await fetch(workerUrl, {
        signal: AbortSignal.timeout(10_000),
      });
      expect(landing.ok).toBe(true);
      const html = await landing.text();
      expect(html.toLowerCase()).toContain("html");
      console.log("[new-instance-e2e] Landing page OK");

      // Verify OAuth discovery endpoint
      const discovery = await fetch(
        `${workerUrl}/.well-known/oauth-authorization-server`,
        { signal: AbortSignal.timeout(10_000) },
      );
      expect(discovery.ok).toBe(true);
      const oauthMeta = (await discovery.json()) as {
        issuer?: string;
        authorization_endpoint?: string;
        token_endpoint?: string;
      };
      expect(oauthMeta.issuer).toBeDefined();
      expect(oauthMeta.authorization_endpoint).toBeDefined();
      expect(oauthMeta.token_endpoint).toBeDefined();
      console.log("[new-instance-e2e] OAuth discovery OK");

      // Verify info endpoint returns server metadata
      const info = await fetch(`${workerUrl}/info`, {
        signal: AbortSignal.timeout(10_000),
      });
      expect(info.ok).toBe(true);
      const infoData = (await info.json()) as Record<string, unknown>;
      expect(infoData).toBeDefined();
      console.log("[new-instance-e2e] Info endpoint OK");

      console.log("[new-instance-e2e] Step 12 passed: hosted worker responds correctly");
    } finally {
      await worker.stop();
    }
  }, 60_000);
});

// =============================================================================
// Container Mode E2E
// =============================================================================

describeOrSkip("new-instance container mode E2E", () => {
  let tempDir: string;
  let projectDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-container-e2e-"));
    projectDir = path.join(tempDir, "container-project");
    console.log(`[Container E2E] Temp dir: ${tempDir}`);
  }, 30_000);

  afterAll(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
      console.log("[Container E2E] Temp dir cleaned up");
    } catch {
      // Ignore cleanup errors
    }
  }, 15_000);

  // ── Step 1: Scaffold ────────────────────────────────────────────────────
  test("Step 1: scaffold project", () => {
    const cliBin = path.resolve(__dirname, "../../dist/index.js");
    execFileSync("node", [cliBin, "container-project"], {
      cwd: tempDir,
      encoding: "utf-8",
      timeout: 30_000,
      stdio: "inherit",
    });

    expect(fs.existsSync(path.join(projectDir, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "src/index.ts"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "src/config/mcp-servers.ts"))).toBe(true);

    // Rewrite deps to monorepo file: references (same as main E2E)
    const monorepoRoot = path.resolve(__dirname, "../../../..");
    const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf-8"));
    if (pkg.dependencies?.["@umbraco-cms/mcp-server-sdk"]) {
      pkg.dependencies["@umbraco-cms/mcp-server-sdk"] = `file:${path.join(monorepoRoot, "packages/mcp-server-sdk")}`;
    }
    if (pkg.dependencies?.["@umbraco-cms/mcp-hosted"]) {
      pkg.dependencies["@umbraco-cms/mcp-hosted"] = `file:${path.join(monorepoRoot, "packages/hosted-mcp")}`;
    }
    fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

    // Force install-links so file: refs are copied (not symlinked) — see main E2E Step 1.
    fs.writeFileSync(path.join(projectDir, ".npmrc"), "install-links=true\n");

    console.log("[Container E2E] Step 1 passed: project scaffolded");
  });

  // ── Step 2: Run container mode init (no instance) ───────────────────────
  test("Step 2: container init removes API tools, keeps chaining", async () => {
    const { removeApiTools } = await import("../../src/init/remove-api-tools.js");
    const { removeExamples } = await import("../../src/init/remove-examples.js");

    // Simulate what container mode init does (without prompts)
    removeExamples(projectDir);
    removeApiTools(projectDir);

    // Verify API tools removed
    expect(fs.existsSync(path.join(projectDir, "orval.config.ts"))).toBe(false);
    expect(
      fs.existsSync(path.join(projectDir, "src/umbraco-api/api/generated")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(projectDir, "src/umbraco-api/tools/umbraco-server")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(projectDir, "src/umbraco-api/tools/example")),
    ).toBe(false);

    // Verify chaining infrastructure kept
    expect(
      fs.existsSync(path.join(projectDir, "src/config/mcp-servers.ts")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(projectDir, "src/umbraco-api/mcp-client.ts")),
    ).toBe(true);

    // Verify mocks kept
    expect(fs.existsSync(path.join(projectDir, "src/mocks"))).toBe(true);

    // Verify worker.ts kept
    expect(fs.existsSync(path.join(projectDir, "src/worker.ts"))).toBe(true);

    // Verify generate script removed from package.json
    const pkg = JSON.parse(
      fs.readFileSync(path.join(projectDir, "package.json"), "utf-8"),
    );
    expect(pkg.scripts.generate).toBeUndefined();

    // Verify index.ts doesn't reference API client
    const indexTs = fs.readFileSync(
      path.join(projectDir, "src/index.ts"),
      "utf-8",
    );
    expect(indexTs).not.toContain("configureApiClient");
    expect(indexTs).not.toContain("getExampleUmbracoAddOnAPI");
    // But still has chaining
    expect(indexTs).toContain("mcpClientManager");
    expect(indexTs).toContain("discoverProxiedTools");

    console.log("[Container E2E] Step 2 passed: API tools removed, chaining intact");
  });

  // ── Step 3: npm install + TypeScript compile ────────────────────────────
  test("Step 3: container project compiles cleanly", () => {
    console.log("[Container E2E] Installing dependencies...");
    execFileSync("npm", ["install"], {
      cwd: projectDir,
      encoding: "utf-8",
      timeout: 120_000,
      stdio: "inherit",
    });

    console.log("[Container E2E] Running TypeScript compile...");
    // Exclude worker.ts — file: refs cause duplicate type issues (see Step 9)
    const tsconfig = JSON.parse(fs.readFileSync(path.join(projectDir, "tsconfig.json"), "utf-8"));
    tsconfig.exclude = [...(tsconfig.exclude || []), "src/worker.ts"];
    fs.writeFileSync(path.join(projectDir, "tsconfig.e2e.json"), JSON.stringify(tsconfig, null, 2));
    execFileSync("npx", ["tsc", "--noEmit", "-p", "tsconfig.e2e.json"], {
      cwd: projectDir,
      encoding: "utf-8",
      timeout: 60_000,
      stdio: "inherit",
    });

    console.log("[Container E2E] Step 3 passed: TypeScript compiles cleanly");
  }, 180_000);

  // ── Step 4: npm run build succeeds ──────────────────────────────────────
  test("Step 4: container project builds", () => {
    console.log("[Container E2E] Building...");
    execFileSync("npm", ["run", "build"], {
      cwd: projectDir,
      encoding: "utf-8",
      timeout: 60_000,
      stdio: "inherit",
    });

    expect(fs.existsSync(path.join(projectDir, "dist/index.js"))).toBe(true);
    console.log("[Container E2E] Step 4 passed: build succeeds");
  }, 120_000);

  // ── Step 5: Hosted worker starts ────────────────────────────────────────
  test("Step 5: container worker starts and responds", async () => {
    // Write .dev.vars for the worker (no real Umbraco needed for landing page)
    fs.writeFileSync(
      path.join(projectDir, "tests/hosted-e2e/.dev.vars"),
      [
        "UMBRACO_BASE_URL=http://localhost:9999",
        "UMBRACO_SERVER_URL=http://localhost:9999",
        "UMBRACO_OAUTH_CLIENT_ID=umbraco-back-office-mcp",
        "COOKIE_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        "ENABLE_INFO_ENDPOINT=true",
      ].join("\n"),
    );

    const { unstable_dev } = await import("wrangler");
    const worker = await unstable_dev(
      path.join(projectDir, "src/worker.ts"),
      {
        config: path.join(projectDir, "tests/hosted-e2e/wrangler.e2e.toml"),
        experimental: { disableExperimentalWarning: true },
        vars: {
          UMBRACO_BASE_URL: "http://localhost:9999",
          UMBRACO_SERVER_URL: "http://localhost:9999",
          UMBRACO_OAUTH_CLIENT_ID: "umbraco-back-office-mcp",
          COOKIE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          ENABLE_INFO_ENDPOINT: "true",
        },
        logLevel: "error",
      },
    );

    try {
      const workerUrl = `http://${worker.address}:${worker.port}`;

      // Landing page
      const landing = await fetch(workerUrl, { signal: AbortSignal.timeout(10_000) });
      expect(landing.ok).toBe(true);

      // OAuth discovery
      const discovery = await fetch(
        `${workerUrl}/.well-known/oauth-authorization-server`,
        { signal: AbortSignal.timeout(10_000) },
      );
      expect(discovery.ok).toBe(true);

      console.log(`[Container E2E] Step 5 passed: worker running at ${workerUrl}`);
    } finally {
      await worker.stop();
    }
  }, 60_000);
});

