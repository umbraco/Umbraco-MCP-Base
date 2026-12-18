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
      // Production code has no unexplained `any`: the few that remain carry an
      // inline disable saying why. Tests are relaxed below.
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
    // Ambient declarations mirror third-party signatures, generics included.
    files: ["**/*.d.ts"],
    rules: { "@typescript-eslint/no-unused-vars": "off" },
  },
  {
    files: ["**/__tests__/**", "**/*.test.ts", "tests/**", "**/jest*.ts"],
    languageOptions: { globals: { ...globals.jest } },
    rules: {
      // Mocks and fixtures lean on `any`; surface it without failing lint.
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
  {
    // Cleared: the SDK's tests use the typed helpers in
    // `src/helpers/__tests__/tool-harness.ts` instead of `any`. Move each
    // workspace up here as its tests reach zero.
    files: ["packages/mcp-server-sdk/**"],
    rules: { "@typescript-eslint/no-explicit-any": "error" },
  },
);
