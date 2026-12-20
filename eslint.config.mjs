// @ts-check
import eslint from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";
import globals from "globals";

export default defineConfig(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "build/**",
      "coverage/**",
      "**/test-results/**",
      "**/.wrangler/**",
      ".worktrees/**",
      ".claude/**",
      "**/__snapshots__/**",
      "docs/**",
      "tests/umbraco-instance/**",
      "template/demo-site/**",
      // Orval-generated Umbraco Management API client
      "template/src/umbraco-api/api/generated/**",
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // No unexplained `any`, tests included: the few that remain carry an
      // inline disable saying why. SDK and hosted-mcp tests have typed helpers
      // in `__tests__/tool-harness.ts`.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      // `ToolDefinition<{}, ...>` is the established type for tools with no input.
      "@typescript-eslint/no-empty-object-type": ["error", { allowObjectTypes: "always" }],
      "no-empty": ["error", { allowEmptyCatch: true }],
      // Input sanitizers deliberately match control characters.
      "no-control-regex": "off",
    },
  },
  {
    // stdout is the MCP protocol stream in stdio mode; log to stderr instead.
    files: ["packages/mcp-server-sdk/src/**/*.ts", "template/src/**/*.ts"],
    ignores: [
      "packages/mcp-server-sdk/src/cli/**",
      "packages/mcp-server-sdk/src/evals/**",
      "**/__tests__/**",
      "**/*.test.ts",
    ],
    rules: {
      "no-console": ["error", { allow: ["error", "warn"] }],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "MemberExpression[object.object.name='process'][object.property.name='stdout'][property.name='write']",
          message: "stdout is the MCP protocol stream; use console.error.",
        },
      ],
    },
  },
  {
    // Ambient declarations mirror third-party signatures, generics included.
    files: ["**/*.d.ts"],
    rules: { "@typescript-eslint/no-unused-vars": "off" },
  },
  {
    files: ["**/__tests__/**", "**/*.test.ts", "tests/**", "**/jest*.ts"],
    languageOptions: { globals: { ...globals.jest } },
  },
);
