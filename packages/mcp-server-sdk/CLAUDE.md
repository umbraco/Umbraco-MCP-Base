# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with the `@umbraco-cms/mcp-server-sdk` package.

## Package Overview

Core npm package providing infrastructure for building Umbraco MCP servers. Published to npm as `@umbraco-cms/mcp-server-sdk`.

## Commands

```bash
npm run build          # Build with tsup
npm run compile        # Type-check only
npm run test           # Run all tests (parallel + stdio)
npm run test:parallel  # Unit tests (parallel Jest workers)
npm run test:stdio     # MCP client stdio tests (sequential, --runInBand)
npm run test:watch     # Watch mode
npm run clean          # Remove dist/
```

`test` runs in two phases: most tests run in parallel, then `manager.test.ts` and `proxy.test.ts` run sequentially because they spawn child processes via `npx tsx` which times out under parallel load.

**Single test:** `NODE_OPTIONS='--experimental-vm-modules' npx jest src/path/__tests__/file.test.ts`

## Source Structure

```
src/
├── helpers/           # Tool result formatting, API call helpers, decorators
├── http/              # Fetch client, OAuth auth, Orval mutators
├── types/             # ToolDefinition, ToolCollectionExport, etc.
├── config/            # Server configuration loading (getServerConfig)
├── tool-filtering/    # Mode/slice/collection filtering logic
├── mcp-client/        # MCP chaining (McpClientManager)
├── testing/           # Test utilities (setupTestEnvironment, snapshot helpers)
├── evals/             # LLM eval framework (runScenarioTest, agent-runner)
├── version-check/     # Umbraco version compatibility
├── umbraco-version/   # Per-request connected Umbraco version (getUmbracoVersion, isAtLeast)
├── request-context/   # AsyncLocalStorage store for carried request values + hosted session values (hosts enter, SDK reads)
├── file/              # File extension detection
└── constants/         # Umbraco well-known IDs
```

## Package Exports

| Entry Point | Modules |
|-------------|---------|
| `.` (main) | helpers, types, config, tool-filtering, mcp-client, version-check, constants |
| `./testing` | setupTestEnvironment, setupMswServer, snapshot normalization, mock helpers, `expectToolSchemasAcceptUmbracoKeys` / `NON_RFC_UMBRACO_KEYS` (schema guard: use `z.guid()`, not `z.uuid()`, for Umbraco keys) |
| `./evals` | runScenarioTest, runAgentTest, verification helpers, configureEvals |
| `./config` | getServerConfig |
| `./helpers` | API call helpers, `resolveMediaTypeId` |
| `./types` | Type definitions only |
| `./constants` | Umbraco well-known IDs (BLANK_UUID, media type aliases, fresh-install-only media/data type IDs, etc.) |
| `./orval` | Build-time codegen helpers: import fixer, untyped-array relaxer, zod post-processor, target-major transformer. **Deliberately not in the main barrel** — they import `fs`/`path`, and the main barrel is what hosted-mcp bundles into a Cloudflare Worker. |

## Key Exports

**Tool Creation:**
- `ToolDefinition<InputSchema, OutputSchema>` - Type-safe tool interface
- `ToolCollectionExport` - Collection grouping with metadata
- `withStandardDecorators` - Applies error handling + pre-execution checks
- `withErrorHandling`, `withPreExecutionCheck` - Individual decorators
- `createToolResult`, `createToolResultError` - Result formatting

**API Helpers:**
- `executeGetApiCall` - GET single item
- `executeGetItemsApiCall` - GET collections (wraps in `{ items: [...] }`)
- `executeVoidApiCall` - DELETE/PUT/POST without response body
- `emptyOutputShape` / `EmptyOutputShape` - `outputSchema` for a void tool; `withStandardDecorators` (via `withEmptyOutput`) then adds `structuredContent: {}` on success so MCP output validation passes
- `CAPTURE_RAW_HTTP_RESPONSE` - Required option for all API calls
- `configureApiClient` - Set up the API client provider (stdio/CLI/test fallback; the per-request store wins)
- `resolveMediaTypeId` - Media type id by alias on the connected site, cached per base URL. Use instead of the `*_MEDIA_TYPE_ID` constants, which are fresh-install keys only

**HTTP Client:**
- `initializeUmbracoFetch` - Initialize with baseUrl, clientId, clientSecret
- `UmbracoManagementClient` - Orval mutator for generated API clients
- `createUmbracoFetchClient` - Factory for custom client instances (advanced)

**CLI Helpers:**
- `handleCliCommands` - One-call handler for `--list-tools`, `--describe-tool`, `--generate-context` (prints + exits if a flag is set)
- `toolToJsonSchema`, `toolToSummary`, `formatToolTable` - Lower-level introspection utilities
- `generateContextFile` - Generate CONTEXT.md from collections

**Tool Filtering:**
- `createCollectionConfigLoader` - Load filter config from registries
- `shouldIncludeTool`, `filterTools` - Apply filtering rules
- `validateSliceNames`, `validateModeNames` - Config validation
- `expandModesToCollections` - Resolve modes to collection lists

**Testing:**
- `setupTestEnvironment` - Mocks console.error in beforeEach/afterEach
- `setupMswServer` - MSW lifecycle for API mocking
- `createMockRequestHandlerExtra` - Handler context for tool tests

**Evals:**
- `runScenarioTest` - Test body function for Jest
- `runAgentTest` - Low-level agent execution
- `configureEvals` - Set up MCP server path and options
- `verifyRequiredToolCalls`, `verifySuccessMessage` - Assertions

## Per-Session State (Hosted)

Hosted code must not keep per-session values (tokens, clients, servers, token keys) in module scope: one Cloudflare isolate hosts several Durable Objects (MCP sessions) that share it. Put them in the per-request store (`request-context/async-request-context.ts`, `runWithRequestContext`) and read them through its accessors. `UmbracoManagementClient`, `getApiClient()` and `getServerRef()` read the store first and, per key, fall back to `setCustomTransport` / `configureApiClient` / `setServerRef` whenever the store has no value for that key or no store is active (the fallbacks are for stdio, CLI, tests). `getSessionUmbracoAuth()` gives raw `fetch` callers the session's `{ baseUrl, accessToken }`. Hosted servers must pass `clientFactory` (the session's `apiClientProvider`); code registered directly on a hosted server enters the store with `runInSessionContext(server, fn)` from `@umbraco-cms/mcp-hosted`. Hosts that share an isolate call `requireRequestContext()` (hosted does): the three accessors then throw outside a store instead of falling back, and hosted start-up fails when `isRequestContextStoreAvailable()` is false. The flag is process-wide and never cleared by hosts; test suites that run the hosted path call the test-only `resetRequireRequestContext()` in `afterEach`. `InProcessConnection.callTool` scopes a chained server's `clientFactory` with a nested store and never swaps the module client.

## Testing Conventions

- Tests live in `__tests__/` directories adjacent to source
- Test files named `*.test.ts`
- Uses Jest with ESM (`--experimental-vm-modules`)
- Most toolkit tests are pure unit tests; HTTP-client tests (`src/http/__tests__/`) mock `fetch` directly; MSW (`msw/node` + `setupMswServer`) is used where a test needs a fake Management API (e.g. `resolve-media-type-id.test.ts`)

## Build

Uses tsup with multiple entry points. Output to `dist/` with `.js` and `.d.ts` files.
