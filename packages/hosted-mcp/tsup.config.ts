import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/testing/index.ts", "src/cloud/index.ts"],
  format: ["esm"],
  dts: {
    compilerOptions: {
      types: ["@cloudflare/workers-types", "@types/jest", "node"],
    },
  },
  sourcemap: true,
  clean: true,
  target: "es2022",
  // Keep `with { type: "json" }` on the external provider package.json import
  // (auth/oauth-provider-version.ts): Node refuses a JSON import without it.
  esbuildOptions(options) {
    options.supported = { ...options.supported, "import-attributes": true };
  },
  external: [
    "@cloudflare/agents",
    "@cloudflare/workers-oauth-provider",
    "@modelcontextprotocol/sdk",
    "@umbraco-cms/mcp-server-sdk",
    "@playwright/test",
  ],
});
