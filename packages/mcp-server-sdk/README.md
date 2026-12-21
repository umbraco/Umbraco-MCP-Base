# @umbraco-cms/mcp-server-sdk

Umbraco-specific MCP infrastructure and patterns for building MCP servers that expose Umbraco APIs.

## Installation

```bash
npm install @umbraco-cms/mcp-server-sdk
```

## Overview

This SDK provides reusable infrastructure for building MCP (Model Context Protocol) servers that expose Umbraco APIs to AI assistants. It includes:

- **Tool result formatting** - Standardized response formatting with ProblemDetails error handling
- **Tool decorators** - Error handling, validation, and composition patterns
- **API call helpers** - Simplified API execution with automatic error handling
- **Configuration** - Collection and slice-based tool filtering with mode presets
- **Testing utilities** - Snapshot normalization and test environment setup
- **Eval testing** - LLM-based acceptance testing using Claude Agent SDK
- **Type definitions** - ToolDefinition, ToolCollectionExport, and configuration types

## Quick Start

### 1. Configure the API Client

At application startup, configure the API client provider:

```typescript
import { configureApiClient } from '@umbraco-cms/mcp-server-sdk';
import { MyApiClient } from './api/client.js';

configureApiClient(() => MyApiClient.getClient());
```

### 2. Create Tools

```typescript
import { z } from 'zod';
import {
  withStandardDecorators,
  executeGetApiCall,
  CAPTURE_RAW_HTTP_RESPONSE,
  ToolDefinition,
} from '@umbraco-cms/mcp-server-sdk';

const inputSchema = {
  // Umbraco keys are not always RFC 4122, so use guid() rather than uuid()
  id: z.guid().describe('The item ID'),
};

const getItemTool: ToolDefinition<typeof inputSchema> = {
  name: 'get-item',
  description: 'Gets an item by ID',
  inputSchema,
  slices: ['read'],
  annotations: {
    readOnlyHint: true,
  },
  handler: async ({ id }) => {
    return executeGetApiCall((client) =>
      client.getItemById(id, CAPTURE_RAW_HTTP_RESPONSE)
    );
  },
};

export default withStandardDecorators(getItemTool);
```

### 3. Create Tool Collections

```typescript
import { ToolCollectionExport } from '@umbraco-cms/mcp-server-sdk';
import getItemTool from './get/get-item.js';
import createItemTool from './post/create-item.js';

const collection: ToolCollectionExport = {
  metadata: {
    name: 'item',
    displayName: 'Item Tools',
    description: 'Tools for managing items',
  },
  tools: (user) => [
    getItemTool,
    createItemTool,
  ],
};

export default collection;
```

## API Reference

### HTTP Client

The SDK provides a fetch-based client for the Umbraco Management API with OAuth authentication. Works in Node.js 22+ and Cloudflare Workers — no extra HTTP client dependency required.

#### `initializeUmbracoFetch(config)`

Initialize the HTTP client at application startup. Must be called before making API requests.

```typescript
import { initializeUmbracoFetch } from '@umbraco-cms/mcp-server-sdk';

initializeUmbracoFetch({
  baseUrl: 'https://localhost:44391',
  clientId: 'my-client-id',
  clientSecret: 'my-client-secret'
});
```

Features:
- Automatic OAuth token refresh
- Self-signed certificate support in development
- Repeat-style query string serialization for array params
- Error logging — failed requests log status, method and path to stderr only. Response bodies can echo submitted values (names, emails, content fields) and MCP clients capture stderr in their own logs, so bodies are logged only on opt-in: `enableLogging: true` on `createUmbracoFetchClient`, or `UMBRACO_MCP_LOG_ERROR_BODIES=true` for the singleton client (which also makes the tool error handler log the full error instead of just the tool name and status)
- Request tracing — `enableLogging: true` on `createUmbracoFetchClient` also logs a `Request:` / `Response:` line per call. These go to stderr via `console.error` (stdout carries the protocol in stdio servers), so hosts that grade logs by stream — e.g. Cloudflare Workers observability — record them at error level. Leave it off in production if that would trip error-rate alerts

#### `UmbracoManagementClient`

Orval mutator for generated API clients. Use with `client: "axios"` in your Orval config — the mutator accepts a config-object shape `{ url, method, params, data, headers }` and supports `returnFullResponse` for the SDK's `CAPTURE_RAW_HTTP_RESPONSE` helpers.

```typescript
// orval.config.ts
export default {
  myApi: {
    output: {
      client: 'axios',
      target: './src/api/client.ts',
      override: {
        mutator: {
          path: '@umbraco-cms/mcp-server-sdk',
          name: 'UmbracoManagementClient',
        }
      }
    }
  }
};
```

#### `createUmbracoFetchClient(options)`

Factory for creating isolated client instances (advanced use cases like testing or multiple Umbraco instances).

```typescript
import { createUmbracoFetchClient } from '@umbraco-cms/mcp-server-sdk';

const { mutator, initialize, clearToken } = createUmbracoFetchClient();
initialize({ baseUrl, clientId, clientSecret });
```

### Tool Helpers

#### `createToolResult(structuredContent?, includeStructured?, content?)`

Creates a standardized MCP tool result with structured content.

```typescript
import { createToolResult } from '@umbraco-cms/mcp-server-sdk';

// Success response with data
return createToolResult({ name: 'Test', id: '123' });

// Success without structured content
return createToolResult(undefined, false);

// With additional text content
return createToolResult({ id: '123' }, true, [{ type: 'text', text: 'Created' }]);
```

#### `createToolResultError(errorData)`

Creates an error tool result with ProblemDetails format. The payload is sent as JSON in a text `content` block with `isError: true`, never as `structuredContent`, because validating MCP clients would otherwise check it against the tool's success `outputSchema` and reject it. Strings are sent as-is.

```typescript
import { createToolResultError } from '@umbraco-cms/mcp-server-sdk';

return createToolResultError({
  status: 404,
  title: 'Not Found',
  detail: 'The requested item was not found'
});
```

### API Call Helpers

**Important:** Always pass `CAPTURE_RAW_HTTP_RESPONSE` to API calls to ensure proper error handling.

#### `executeGetApiCall(apiCall)`

Executes a GET API call with automatic error handling.

```typescript
import { executeGetApiCall, CAPTURE_RAW_HTTP_RESPONSE } from '@umbraco-cms/mcp-server-sdk';

return executeGetApiCall((client) =>
  client.getDataTypeById(id, CAPTURE_RAW_HTTP_RESPONSE)
);
```

#### `executeVoidApiCall(apiCall)`

Executes a void API call (DELETE, PUT without response body).

```typescript
import { executeVoidApiCall, CAPTURE_RAW_HTTP_RESPONSE } from '@umbraco-cms/mcp-server-sdk';

return executeVoidApiCall((client) =>
  client.deleteDataTypeById(id, CAPTURE_RAW_HTTP_RESPONSE)
);
```

A void tool can still declare an output schema: use `emptyOutputShape`. `withStandardDecorators` then sets `structuredContent: {}` on a successful result, which the MCP SDK requires once a tool has an `outputSchema`, and `umbraco-mcp-generate-types` emits an empty object type instead of `unknown`. `content` stays `""`, error results are unchanged, and tools whose `outputSchema` is not empty are not affected. Stacks that don't use `withStandardDecorators` can apply `withEmptyOutput` themselves, closest to the handler.

```typescript
import { emptyOutputShape, executeVoidApiCall, withStandardDecorators } from '@umbraco-cms/mcp-server-sdk';

export default withStandardDecorators({
  name: 'delete-data-type',
  description: 'Deletes a data type',
  inputSchema: { id: z.string() },
  outputSchema: emptyOutputShape,
  slices: ['delete'],
  handler: async ({ id }) =>
    executeVoidApiCall((client) => client.deleteDataTypeById(id, CAPTURE_RAW_HTTP_RESPONSE)),
});
```

#### `executeGetItemsApiCall(apiCall)`

Executes a GET API call and wraps the result as `{ items: data }`.

```typescript
import { executeGetItemsApiCall, CAPTURE_RAW_HTTP_RESPONSE } from '@umbraco-cms/mcp-server-sdk';

return executeGetItemsApiCall((client) =>
  client.getTreeAncestors(params, CAPTURE_RAW_HTTP_RESPONSE)
);
```

### Tool Decorators

#### `withStandardDecorators(tool)`

Applies all standard decorators: error handling, telemetry, cursor pagination, input sanitization, dry-run, pre-execution checks, and `structuredContent: {}` for void tools declaring `emptyOutputShape`.

```typescript
import { withStandardDecorators } from '@umbraco-cms/mcp-server-sdk';

export default withStandardDecorators({
  name: 'my-tool',
  description: 'My tool description',
  inputSchema: { /* ... */ },
  slices: ['read'],
  handler: async (params) => { /* ... */ }
});
```

#### `withErrorHandling(tool)`

Wraps a tool with standardized error handling. Catches errors and converts them to ProblemDetails format.

#### `configurePreExecutionHook(hook)`

Configure a custom pre-execution hook (e.g., for version checking).

```typescript
import { configurePreExecutionHook } from '@umbraco-cms/mcp-server-sdk';

configurePreExecutionHook(() => {
  if (versionMismatch) {
    return {
      blocked: true,
      message: 'Version mismatch detected',
      clearAfterUse: () => clearWarning()
    };
  }
  return undefined;
});
```

### Validation Errors

#### `ToolValidationError`

Custom error class for business logic validation errors.

```typescript
import { ToolValidationError } from '@umbraco-cms/mcp-server-sdk';

throw new ToolValidationError({
  title: 'Invalid Input',
  detail: 'Name cannot be empty',
  extensions: {
    field: 'name'
  }
});
```

#### Rejecting unknown arguments

By default, an argument key the tool's input schema doesn't declare is dropped
and the call goes ahead, so a caller that misremembers a key gets a normal
success. Opt in to reject the call instead. The tool doesn't run, and the caller
gets an `isError` result with the path of each unknown key (the first 10, each
cut to 100 characters), such as `fields[0].mandatory`. Argument values are never
included.

For tools registered on your server:

```typescript
import { useStrictToolArguments } from '@umbraco-cms/mcp-server-sdk';

useStrictToolArguments(server);
```

For tools called through an in-process chained connection, which validates on
its own:

```typescript
manager.registerServer({
  transport: 'in-process',
  name: 'cms',
  collections,
  strictToolArguments: true,
});
```

With `registerChainedTools` from `@umbraco-cms/mcp-hosted`, set
`strictToolArguments: true` on `chainedServer`.

Keys accepted through `z.record` or a passthrough object are not unknown, and a
tool registered without an `inputSchema` is not checked. `--call` on the CLI still
only warns.

Each rejection is recorded as one `input_validation_error` span, titled
`unrecognized_keys` with no key names. For tools on your server, that needs
`useInputValidationTelemetry` too; chained connections always record it.

> **Some schemas will have valid calls rejected.** The check compares the
> arguments sent with the parsed result, so don't opt in if an input schema:
>
> - renames keys with a transform, because the original keys look unknown
> - has a union where an earlier option also matches and drops a key that only a
>   later option declares, such as `z.union([z.object({ a }), z.object({ a, b })])`.
>   Put the more specific option first, or use `z.discriminatedUnion`.

### Types

#### `ToolDefinition<InputArgs, OutputArgs, TUser>`

Core tool definition interface.

```typescript
interface ToolDefinition<InputArgs, OutputArgs, TUser> {
  name: string;
  description: string;
  inputSchema?: InputArgs;
  outputSchema?: OutputArgs;
  handler: ToolCallback<InputArgs>;
  enabled?: (user: TUser) => boolean;
  slices: ToolSliceName[];
  annotations?: Partial<ToolAnnotations>;
  _meta?: Record<string, unknown>;
}
```

`_meta` is forwarded verbatim to the MCP `tools/list` entry, so host-specific
extensions reach the client. For example, ChatGPT's connector expects
`_meta: { "openai/fileParams": ["fieldName"] }` to know which top-level input
parameter is a user-attached file (and should be rewritten into a
`{ download_url, file_id, mime_type, file_name }` object on the way through).

```typescript
{
  name: "create-media-from-file",
  description: "...",
  inputSchema: { file: fileSchema, name: z.string(), mediaTypeName: z.string() },
  _meta: { "openai/fileParams": ["file"] },
  slices: ["create"],
  handler: async ({ file, name, mediaTypeName }) => { /* ... */ },
}
```

The `@umbraco-cms/mcp-hosted` registration loop forwards `_meta` when calling
`McpServer.registerTool`, so collection-resident tools see it on the wire
without any extra plumbing.

#### `ToolCollectionExport`

Interface for tool collection modules.

```typescript
interface ToolCollectionExport {
  metadata: ToolCollectionMetadata;
  tools: (user: UserModel) => ToolDefinition<any, any>[];
}
```

#### `ToolSliceName`

Valid slice names for tool categorization:
- CRUD: `'create'`, `'read'`, `'update'`, `'delete'`
- Navigation: `'tree'`, `'folders'`
- Query: `'search'`, `'list'`, `'references'`
- Workflow: `'publish'`, `'recycle-bin'`, `'move'`, `'copy'`, `'sort'`, `'validate'`, `'rename'`
- And more...

### Configuration

#### `createCollectionConfigLoader(options)`

Creates a configuration loader for collection-based tool filtering.

```typescript
import { createCollectionConfigLoader, ToolModeDefinition } from '@umbraco-cms/mcp-server-sdk';

const modes: ToolModeDefinition[] = [
  {
    name: 'content',
    displayName: 'Content Management',
    description: 'Document creation and editing',
    collections: ['document', 'document-version']
  }
];

const loader = createCollectionConfigLoader({
  modeRegistry: modes,
  allModeNames: modes.map(m => m.name)
});

const config = loader.loadFromConfig(serverConfig);
```

## Testing Utilities

Import from `@umbraco-cms/mcp-server-sdk/testing`:

```typescript
import {
  setupTestEnvironment,
  createSnapshotResult,
  createMockRequestHandlerExtra,
  BLANK_UUID,
} from '@umbraco-cms/mcp-server-sdk/testing';

describe('my-tool', () => {
  // Handles console.error mocking
  setupTestEnvironment();

  it('should return data', async () => {
    const context = createMockRequestHandlerExtra();
    const result = await myTool.handler({ id: BLANK_UUID }, context);

    // Normalizes IDs and dates for snapshot testing
    expect(createSnapshotResult(result)).toMatchSnapshot();
  });
});
```

### Testing Helpers

- `setupTestEnvironment()` - Sets up and tears down test environment
- `createSnapshotResult(result, id?)` - Normalizes IDs and dates for snapshots
- `createMockRequestHandlerExtra()` - Creates mock request handler context
- `BLANK_UUID` - Constant for normalized UUID in snapshots
- `normalizeObject(obj, id?)` - Normalizes a single object
- `normalizeErrorResponse(obj, id?)` - Normalizes error responses

## MCP Chaining

Chain multiple MCP servers together, enabling internal delegation and tool proxying.

### Basic Usage

```typescript
import {
  createMcpClientManager,
  discoverProxiedTools,
  proxiedToolsToDefinitions,
} from '@umbraco-cms/mcp-server-sdk';

// Create manager with filter passthrough
const manager = createMcpClientManager({
  filterConfig: { slices: ['read', 'list'] }
});

// Register a chained MCP server
manager.registerServer({
  name: 'cms',
  command: 'npx',
  args: ['-y', '@umbraco-cms/mcp-dev'],
  env: {
    UMBRACO_BASE_URL: process.env.UMBRACO_BASE_URL,
    UMBRACO_CLIENT_ID: process.env.UMBRACO_CLIENT_ID,
    UMBRACO_CLIENT_SECRET: process.env.UMBRACO_CLIENT_SECRET,
  },
  proxyTools: true
});

// Internal delegation - call chained server tools programmatically
const result = await manager.callTool('cms', 'get-document', { id: '...' });

// Tool proxying - expose chained tools to parent client
const proxiedTools = await discoverProxiedTools(manager);
const toolDefinitions = proxiedToolsToDefinitions(proxiedTools, manager);
```

### Proxy Utilities

- `discoverProxiedTools(manager)` - Discover all tools from registered servers
- `isProxiedToolName(name)` - Check if a tool name is a proxied tool
- `parseProxiedToolName(name)` - Parse server and tool name from proxied name
- `createProxyHandler(manager)` - Create a handler for proxied tool calls
- `proxiedToolsToDefinitions(tools, manager)` - Convert to ToolDefinition array

## Version Check

Verify Umbraco server version compatibility at startup.

**`expectedUmbracoMajor` is required, and you should not hand-write it.** It is the Umbraco
major your server's tools were generated against, compared at startup against the connected
instance's major version. Because it is required, a server that omits it is a *compile error*
rather than a silently disabled check.

The value is discovered at generation time: `createUmbracoTargetMajorTransformer` (an orval
input transformer) resolves the target major during `npm run generate` and stamps it into a
generated constant, so regenerating against a newer Umbraco updates it automatically. See
[Deriving the target major](#deriving-the-target-major).

`mcpVersion` is accepted for logging/diagnostics but is **never** compared: an MCP server's own
package version has no relationship to the Umbraco major it targets (a scaffolded project
starts at `1.0.0`), so comparing against it falsely flagged every new project as incompatible
([#220](https://github.com/umbraco/Umbraco-MCP-Base/issues/220)).

### Startup guard: `runStartupVersionCheck`

Stdio entry points should use `runStartupVersionCheck`, which runs the whole guard in one call
and never throws:

```typescript
import {
  runStartupVersionCheck,
  UmbracoManagementClient,
  CAPTURE_RAW_HTTP_RESPONSE,
  SERVER_INFORMATION_PATH,
  type HttpResponse,
} from '@umbraco-cms/mcp-server-sdk';
import { UMBRACO_TARGET_MAJOR } from './config/umbraco-target.generated.js';

const versionCheckMessage = await runStartupVersionCheck({
  // UMBRACO_EXPECTED_MAJOR / --umbraco-expected-major from your config loader.
  expectedUmbracoMajorOverride: serverConfig.custom.expectedUmbracoMajor,
  generatedUmbracoMajor: UMBRACO_TARGET_MAJOR,
  mcpVersion: packageJson.version, // diagnostics only — not compared
  client: {
    getServerInformation: async ({ signal } = {}) => {
      const response = (await UmbracoManagementClient<{ version: string }>(
        { url: SERVER_INFORMATION_PATH, method: 'GET' },
        { ...CAPTURE_RAW_HTTP_RESPONSE, signal },
      )) as unknown as HttpResponse<{ version: string }>;
      return { version: response.data.version };
    },
  },
  // timeoutMs: 5000, // default
});

const server = new McpServer(
  { name, version },
  versionCheckMessage ? { instructions: versionCheckMessage } : undefined,
);
```

It:

- resolves the expected major with `resolveExpectedUmbracoMajor(override, generated)` — a
  non-blank (trimmed) override wins; `undefined`, `""` or whitespace falls back to the generated
  major. mcp-hosted uses the same rule for `env.UMBRACO_EXPECTED_MAJOR`;
- bounds the `server/information` lookup with a deadline (`timeoutMs`, default
  `DEFAULT_VERSION_CHECK_TIMEOUT_MS` = 5000). It passes an `AbortSignal` to
  `getServerInformation` — `UmbracoManagementClient` and `createUmbracoFetchClient` also apply
  it to the token request — and enforces the deadline itself in case a client ignores the
  signal. A timeout is handled like an unreachable CMS: a warning that says the version was not
  checked and tools are not blocked;
- calls `checkUmbracoVersion`, then `configureVersionCheckHook()`, so a mismatch blocks the first
  decorated tool call once and a retry succeeds;
- returns `getVersionCheckMessage()` for the server's `instructions`, or `null`;
- never throws. If the guard itself fails, it logs to stderr and returns a message saying the
  version was not checked, so the failure reaches `instructions` instead of looking like a pass.

**Warn first, block later: `prepareStartupVersionCheck`.** The same guard, split in two. It runs
the check and returns `{ message, version, armBlock }` without turning on the block; call
`armBlock()` when tools should start being blocked. Use it when a server must show the warning
before it can block, e.g. a CLI mode that should print the mismatch warning but not refuse a
`--call`:

```typescript
const versionCheck = await prepareStartupVersionCheck({ /* same options */ });
await handleCliCommands(/* … */); // prints versionCheck.message, nothing blocked
versionCheck.armBlock();          // MCP path: a mismatch now blocks the first tool call once
```

`version` is the version the instance reported, as reported, so a server that gates tools by
version doesn't fetch it twice. It is `null` when nothing was fetched: the lookup failed or timed
out, or a parent checked the same major (no request is made). A server that always needs the
version should fetch it itself and pass a `client` that returns the cached result.
`runStartupVersionCheck` is `prepareStartupVersionCheck` followed by `armBlock()`.

**Chained children: `UMBRACO_MCP_PARENT_CHECKED_MAJOR`.** A **parent** MCP server that runs its
own guard and chains this server as a child process sets this in the child's spawn env to the
major it checked against, using `chainedVersionCheckEnv(major)`:

```typescript
env: {
  ...chainedVersionCheckEnv(resolveExpectedUmbracoMajor(override, UMBRACO_TARGET_MAJOR)),
},
```

The child skips its own check (no request, no block, no message) **only when its resolved
expected major is the same major**, so a mismatch isn't reported twice. A child built for a
different major runs its own check, because the parent's check says nothing about it. Children
inherit the env, so the value can reach grandchildren or be set by hand; neither turns the
guard off for a server that targets a different major. Only set it for children that connect to
the same Umbraco instance as the parent.

Every message `checkUmbracoVersion` stores passes instance-supplied text (the reported version,
a fetch error's message) through a sanitiser — control characters replaced, whitespace
collapsed, length capped — since it is meant for `instructions`.

### Lower-level building blocks

`checkUmbracoVersion` computes the result and stores it in a singleton — on its own it does
nothing else observable besides logging to `stderr`. Two more calls are required to make the
warning actually reach the user: `configureVersionCheckHook()` bridges the singleton to
`withPreExecutionCheck` (applied to every tool via `withStandardDecorators`) so a mismatch
pauses tool execution until the user retries, and `getVersionCheckMessage()` lets you fold the
message into the server's `instructions` (or any other client-visible surface) so the
model/user sees it, not just the server log.

```typescript
import {
  checkUmbracoVersion,
  resolveExpectedUmbracoMajor,
  configureVersionCheckHook,
  getVersionCheckMessage,
  clearVersionCheckMessage,
  isToolExecutionBlocked,
} from '@umbraco-cms/mcp-server-sdk';

// The generated constant that `npm run generate` stamps out of the spec.
import { UMBRACO_TARGET_MAJOR } from './config/umbraco-target.generated.js';

// Check version at startup (this alone already logs a mismatch to stderr).
await checkUmbracoVersion({
  mcpVersion: '1.0.0', // diagnostics only — not compared
  // Required. The generated target, with an optional runtime override.
  expectedUmbracoMajor: resolveExpectedUmbracoMajor(process.env.UMBRACO_EXPECTED_MAJOR, UMBRACO_TARGET_MAJOR),
  client: {
    getServerInformation: async () => {
      const response = await api.getServerInformation();
      return { version: response.version };
    }
  }
});

// Bridge the result to withPreExecutionCheck so every tool call actually
// pauses on a mismatch (without this, isToolExecutionBlocked() is set but
// nothing consults it, and the "blocking" is dead code). Safe to call
// unconditionally — nothing is ever blocked when the versions match.
configureVersionCheckHook();

// Surface the message to the client, e.g. via server instructions:
// new McpServer({ name, version }, { instructions: getVersionCheckMessage() ?? undefined })
const message = getVersionCheckMessage();
if (message) {
  console.warn(message);
}

// Check if tools should be blocked
if (isToolExecutionBlocked()) {
  // Handle version mismatch
}

// Clear after user acknowledges (configureVersionCheckHook's hook also does
// this automatically the first time it blocks a tool call)
clearVersionCheckMessage();
```

### Deriving the target major

`createUmbracoTargetMajorTransformer` resolves the Umbraco major your tools target during
`npm run generate` and writes it to a committed TypeScript constant, so no human ever types it.

**It cannot come from the spec.** Every Umbraco Management API spec hard-codes `info.version` to
the literal string `"Latest"` — see `ConfigureUmbracoManagementApiSwaggerGenOptions` in Umbraco
CMS, verified on 15.x through 18.x — as does the shared `ConfigureUmbracoSwaggerGenOptions` that
add-ons (Forms, Commerce, Deploy, …) inherit. There is no version anywhere else in the document
and none in the response headers, so a spec-derived major only works for a committed spec file
that happens to carry a real semver.

**There is exactly one source: the connected instance.** An authenticated `GET
/umbraco/management/api/v1/server/information` — the only server endpoint that reports a real
semver (`server/status` and `server/configuration` are anonymous but version-free). It uses
`UMBRACO_BASE_URL` / `UMBRACO_CLIENT_ID` / `UMBRACO_CLIENT_SECRET`, the same three values the
server itself runs on, so a project that can run its tools needs no extra config. The path is
identical on every Umbraco major: the swagger → openapi rename at 18 moved the spec document
URL, not the `/umbraco/management/api/v1/...` contract.

If the lookup can't answer, generation **throws**. There is deliberately no option, no env var
and no spec fallback for supplying the major another way:

- **Not `info.version`.** Every Umbraco spec hard-codes it to `"Latest"`. An earlier revision
  kept it as a last resort, which could only ever do nothing (an Umbraco-served spec, i.e. every
  real project) or supply a number that isn't Umbraco's (a third-party or add-on spec reporting
  its own release). The one case where it appeared to work was a hand-written sample spec — a
  hardcoded version dressed as a discovered one.
- **Not a `major` option or env var.** You need the instance to fetch the spec anyway, so
  anything able to generate can be asked which Umbraco it is generating against. A value nobody
  revisits is how [#220](https://github.com/umbraco/Umbraco-MCP-Base/issues/220) shipped.

Every value this writes was reported by a running Umbraco. The one exception is deliberate and
labelled: a scaffolding template may commit a `placeholder` value so a fresh project compiles
before anything has been generated, and the generated file's own doc comment says it was not
reported by any Umbraco.

Why an orval **input transformer** rather than a hook: orval's only lifecycle hook,
`afterAllFilesWrite`, receives written file paths and never sees the spec. An input transformer
receives the fully parsed OpenAPI document, so it works identically for a local YAML/JSON file
and a live Umbraco spec URL. Orval `await`s input transformers, so the same extension point can
do the authenticated lookup. It runs on every `orval` invocation, i.e. every `npm run generate`.

```typescript
// orval.config.ts
import 'dotenv/config'; // so UMBRACO_* from .env reach the transformer
import { defineConfig } from 'orval';
import {
  createUmbracoTargetMajorTransformer,
  relaxUntypedArrays,
} from '@umbraco-cms/mcp-server-sdk/orval';

const stampTargetMajor = createUmbracoTargetMajorTransformer({
  outputPath: './src/config/umbraco-target.generated.ts', // resolved against cwd
});

export default defineConfig({
  myApi: {
    input: {
      // Umbraco 18+: /umbraco/openapi/{name}.json
      // Umbraco 17 and earlier: /umbraco/swagger/{name}/swagger.json
      // Either is fine — the target major comes from the instance, not this URL.
      target: 'http://localhost:56472/umbraco/openapi/management.json',
      override: {
        // Transformers compose. stampTargetMajor returns the spec untouched —
        // it only writes the constant as a side effect. It is async; orval
        // awaits input transformers, so returning the promise is correct.
        transformer: (spec) => stampTargetMajor(relaxUntypedArrays(spec)),
      },
    },
    // ... output config
  },
});
```

Produces:

```typescript
// AUTO-GENERATED by @umbraco-cms/mcp-server-sdk's orval target-major transformer.
// Do not edit by hand — regenerate via `npm run generate`.
export const UMBRACO_TARGET_MAJOR = "18";
```

Notes:

- **Commit the generated file.** A freshly scaffolded project must compile before anyone runs
  `generate`. Stamp that committed value with `source: 'placeholder'` so it cannot be mistaken
  for a discovered one.
- **There is no "keep the previous value" fallback.** An unresolvable target major fails the
  build. `checkUmbracoVersion` *blocks* tool execution on a mismatch, so a stale constant is
  indistinguishable from the placeholder that shipped
  [#220](https://github.com/umbraco/Umbraco-MCP-Base/issues/220) — the earlier warn-and-keep
  behaviour meant a project regenerating against a new Umbraco major silently kept the old one.
- **`npm run generate` requires credentials.** That is the trade for never asserting an
  unverified major. In practice `init`/`discover` provisions the API user and writes `.env`
  before `generate` ever runs.
- Against a local Umbraco over HTTPS with a self-signed cert, the lookup needs
  `NODE_TLS_REJECT_UNAUTHORIZED=0` in `.env`, the same variable the server uses. Local only
  (see "TLS certificates" below).
- Each lookup failure warns with its own reason — which of the two requests failed and why —
  before the throw, so a broken `.env` is diagnosable from the generate output.
- The generated file records whether the value was read from an instance or is a scaffold
  placeholder, so a project that has never generated is obvious from the committed file alone.
- The file is only rewritten when the resolved value changes, so a no-op `npm run generate`
  leaves the working tree clean.
- `outputPath` and `constantName` are the only options. Credentials are environment-only by
  design — the same three variables the server already needs — and there is no option for the
  major itself: every extra way to state it is another way to state it wrongly.
- Related exports: `renderTargetMajorModule`, `DEFAULT_TARGET_MAJOR_CONSTANT`,
  `SERVER_INFORMATION_PATH`, `TargetMajorSource`.

### Wiring in scaffolded projects

`template/src/index.ts` shows the full wiring: it calls `runStartupVersionCheck` with
`serverConfig.custom.expectedUmbracoMajor` as the override and `UMBRACO_TARGET_MAJOR` as the
generated major, where `UMBRACO_TARGET_MAJOR` is the generated constant above (re-exported from
`template/src/config/index.ts`). `template/src/config/server-config.ts` exposes the override as
a custom config field so users can retarget without editing code:

| Env var | CLI flag | Effect |
|---------|----------|--------|
| `UMBRACO_EXPECTED_MAJOR` | `--umbraco-expected-major` | Overrides the generated `UMBRACO_TARGET_MAJOR` for a project deliberately pointed at a different Umbraco major. Unset or blank (default) = use `UMBRACO_TARGET_MAJOR`. |
| `UMBRACO_MCP_PARENT_CHECKED_MAJOR` | — | Set by a parent MCP server (via `chainedVersionCheckEnv`) in a chained child's spawn env to the major it already checked. The child skips its startup version check only if it targets that same major. Not a general opt-out. |

`checkUmbracoVersion` still degrades to a no-op (no request, no message, nothing blocked) if the
major it is given is blank — a runtime guard for direct callers, not a supported way to disable
the check. Through `runStartupVersionCheck` a blank override never gets that far: it falls back
to the generated major.

## Eval Testing

For LLM-based acceptance testing using Claude Agent SDK.

Import from `@umbraco-cms/mcp-server-sdk/evals`:

```typescript
import {
  configureEvals,
  runScenarioTest,
  verifyRequiredToolCalls,
} from '@umbraco-cms/mcp-server-sdk/evals';

// Configure before tests
configureEvals({
  mcpServerPath: 'dist/index.js',
  mcpServerName: 'my-mcp-server',
  serverEnv: {
    API_KEY: process.env.API_KEY || '',
    BASE_URL: process.env.BASE_URL || ''
  }
});

describe('integration tests', () => {
  it('should complete workflow',
    runScenarioTest({
      prompt: 'Create an item called _Test, then delete it',
      tools: ['create-item', 'delete-item'],
      requiredTools: ['create-item', 'delete-item'],
      timeout: 120000
    }),
    120000
  );
});
```

### Eval Configuration Options

```typescript
interface EvalConfig {
  mcpServerPath: string;      // Path to MCP server entry point
  mcpServerName: string;      // Name for MCP client
  serverEnv: Record<string, string>;  // Environment variables
  defaultModel?: string;      // Claude model (default: 'claude-sonnet-4-20250514')
  defaultTimeout?: number;    // Test timeout in ms
  verbose?: boolean;          // Enable verbose logging
}
```

## Server Configuration

Load server configuration from environment variables and CLI arguments.

```typescript
import { getServerConfig } from '@umbraco-cms/mcp-server-sdk';

const { config, errors, help } = getServerConfig({
  name: 'my-mcp-server',
  version: '1.0.0',
  fields: [
    { name: 'baseUrl', env: 'UMBRACO_BASE_URL', required: true, type: 'string' },
    { name: 'clientId', env: 'UMBRACO_CLIENT_ID', required: true, type: 'string' },
    { name: 'clientSecret', env: 'UMBRACO_CLIENT_SECRET', required: true, type: 'string', secret: true },
    { name: 'readonly', env: 'UMBRACO_READONLY', type: 'boolean', default: false },
  ]
});

if (help) {
  console.log(help);
  process.exit(0);
}

if (errors.length > 0) {
  console.error('Configuration errors:', errors);
  process.exit(1);
}

// config.baseUrl, config.clientId, etc. are now available
```

## Constants

Well-known Umbraco IDs for common operations.

> **The media type and data type ID constants are fresh-install keys only.**
> Sites upgraded from older Umbraco versions use different keys for the same
> built-in types (e.g. the File media type is `0de4a970-…` on an upgraded site
> but `4c52d8ab-…` on a fresh one), so sending a hard-coded key to such a site
> fails with a 404. Use them for tests and fixtures against a fresh install, and
> resolve the id at runtime for anything that runs against a real site.

### Resolving media type ids

`resolveMediaTypeId(alias)` looks a media type up on the connected site by its
alias, which is stable across installs even when the key is not. It returns the
site's id, or `undefined` when no media type has that alias.

```typescript
import { resolveMediaTypeId, MEDIA_TYPE_ALIASES } from '@umbraco-cms/mcp-server-sdk';

const folderTypeId = await resolveMediaTypeId(MEDIA_TYPE_ALIASES.Folder);
if (!folderTypeId) {
  throw new Error('This site has no Folder media type');
}
```

- Uses `UmbracoManagementClient`, so it works on stdio (after `initializeUmbracoFetch()`), with `setCustomTransport()` and inside hosted sessions. Pass `{ client }` to use another Orval-style mutator; also pass `{ baseUrl }` (the site that client talks to) or its results are not cached.
- Looks candidates up with `GET /umbraco/management/api/v1/item/media-type/search` (which matches names), checks each candidate's alias with `GET /media-type/{id}`, and falls back to walking `GET /tree/media-type/root` / `children` if the type was renamed.
- Found ids are cached per base URL: `{ baseUrl }` if given, else the hosted session's, else the one passed to `initializeUmbracoFetch()`. If none is known, the result is not cached. A miss is cached for one minute, so repeated calls for an alias the site lacks don't each walk the tree; errors are never cached. `clearMediaTypeIdCache()` empties the cache. In a hosted Worker the cache is shared by all sessions for the same site: media type ids are site-wide and not secret, so a user can get an id from the cache that their own permissions wouldn't have let them look up.
- The tree-walk fallback needs access to the media type tree (Settings section). For a user without it, such as an editor with Media access only, the name search still runs. If that finds nothing, the result is `undefined` rather than a 403.
- `MEDIA_TYPE_ALIASES` holds the built-in aliases: `Folder`, `Image`, `File`, `umbracoMediaVideo`, `umbracoMediaAudio`, `umbracoMediaArticle`, `umbracoMediaVectorGraphics`.
- `Folder`, `Image` and `File` have had these aliases since Umbraco 4, so every site has them unless they were deleted. Video, Audio, Article and Vector Graphics were only added to fresh installs in Umbraco 8.14, and no upgrade migration adds them. A site first installed earlier (even one now on 17) won't have them unless someone created them, so handle `undefined` by falling back to `File`. (8.14 seeded them as `Video`, `Audio`, `Article` and `VectorGraphics`, and 8.15 added the `umbracoMedia` prefix for new installs only. The resolver accepts the 8.14 alias when the current one isn't found.)

```typescript
const mediaTypeId =
  (await resolveMediaTypeId(MEDIA_TYPE_ALIASES.Video)) ??
  (await resolveMediaTypeId(MEDIA_TYPE_ALIASES.File));
```

### Looking up data types

Data types have no alias, and neither their keys nor their names are stable across upgraded sites. For example, on a site first installed before Umbraco 8.14, the data type called "Media Picker" is the old picker (`135d60e0-…`) and `MEDIA_PICKER_DATA_TYPE_ID` (`4309a3ea-…`) doesn't exist. Fresh installs named the old picker "(Obsolete) Media Picker" in 8.14 and "Media Picker (legacy)" from 8.15 to 13. The name search (`GET /item/data-type/search`) also matches substrings, so "Media Picker" finds "Multiple Media Picker" and "Image Media Picker" too.

Filter by property editor alias instead, then pick the match by its configuration, because several seeded data types share one editor:

```
GET /umbraco/management/api/v1/filter/data-type?editorAlias=Umbraco.MediaPicker3
```

| Constant | Editor alias |
|---|---|
| `TextString_DATA_TYPE_ID` | `Umbraco.TextBox` |
| `MEDIA_PICKER_DATA_TYPE_ID` | `Umbraco.MediaPicker3` (single item, no type filter) |
| `MEMBER_PICKER_DATA_TYPE_ID` | `Umbraco.MemberPicker` |
| `TAG_DATA_TYPE_ID` | `Umbraco.Tags` |

### Available constants

- `BLANK_UUID` - Empty UUID for testing/snapshots
- Media type aliases: `MEDIA_TYPE_ALIASES` (stable across installs; use with `resolveMediaTypeId`)
- Media type IDs (**deprecated, fresh install only**): `FOLDER_MEDIA_TYPE_ID`, `IMAGE_MEDIA_TYPE_ID`, `FILE_MEDIA_TYPE_ID`, `VIDEO_MEDIA_TYPE_ID`, `AUDIO_MEDIA_TYPE_ID`, `ARTICLE_MEDIA_TYPE_ID`, `VECTOR_GRAPHICS_MEDIA_TYPE_ID`, and the name-keyed `STANDARD_MEDIA_TYPES` map
- Data type IDs (**fresh install only**): `TextString_DATA_TYPE_ID`, `MEDIA_PICKER_DATA_TYPE_ID`, `MEMBER_PICKER_DATA_TYPE_ID`, `TAG_DATA_TYPE_ID`. See [Looking up data types](#looking-up-data-types) for finding them on an arbitrary site
- User group IDs: `TRANSLATORS_USER_GROUP_ID`, `WRITERS_USER_GROUP_ID`

## File Utilities

```typescript
import { detectFileExtensionFromBuffer } from '@umbraco-cms/mcp-server-sdk';

// Detect file extension from binary data
const extension = detectFileExtensionFromBuffer(buffer); // e.g., 'png', 'jpg', 'pdf'
```

## Confirmation Surfaces

Tools that need explicit user approval call `requestApproval` from their
handler. The SDK routes by host capability:

- **Terminal hosts** (Claude Code, MCP Inspector) advertise `elicitation`
  → user sees an Accept/Decline prompt; the boolean reflects their choice.
- **GUI hosts** (Claude.ai, Claude Desktop, ChatGPT) advertise no
  elicitation → `requestApproval` auto-accepts. These hosts render their
  own native per-tool permission dialog (showing the call + args) before
  the tool ever reaches the server, so that UI *is* the consent surface.

```typescript
import { requestApproval, setServerRef, createToolResult } from "@umbraco-cms/mcp-server-sdk";

// At server init:
setServerRef(server.server);

// In a tool handler:
handler: async ({ id }, extra) => {
  if (!await requestApproval(extra, `Unpublish content ${id}?`)) {
    return createToolResult({ message: "Cancelled" });
  }
  // ... proceed
};
```

Cross-host MCP App widget consent was prototyped and rejected (see the
spike in PR #112) — ChatGPT strips `structuredContent` from widget
notifications, Claude.ai doesn't reliably surface `updateModelContext`
to the model, and the LLM has the same protocol access as the widget so
tokens aren't securable. The host-native dialog turned out to be the
right consent surface anyway.

## Per-Session State in Hosted Workers

**Hosted code must not keep per-session values — tokens, clients, servers,
token keys — in module scope.** A Cloudflare isolate can host several Durable
Objects of the same class, and they share module memory. Each MCP session is
its own Durable Object, so a module-level slot is last-session-wins for every
session in the isolate.

`@umbraco-cms/mcp-hosted` puts each session's values in the SDK's per-request
store (`runWithRequestContext`) around every tool call: its transport, API
client provider, MCP `Server` and Umbraco auth. The SDK reads the store first:

- `UmbracoManagementClient` uses the store's transport.
- `getApiClient()` (behind `executeGetApiCall` and friends) uses the store's API client provider.
- `getServerRef()` uses the store's server.
- `getSessionUmbracoAuth()` returns the session's `{ baseUrl, accessToken }`,
  refreshing the token first when it is expired or near expiry. Use it when you
  have to `fetch` Umbraco directly (for example a streaming upload with
  `duplex: "half"`). It does not retry on 401, because a streamed body can't be replayed.

```typescript
import { getSessionUmbracoAuth } from "@umbraco-cms/mcp-server-sdk";

// Inside a hosted tool handler:
const { baseUrl, accessToken } = await getSessionUmbracoAuth();
await fetch(`${baseUrl}/umbraco/management/api/v1/...`, {
  method: "POST",
  headers: { Authorization: `Bearer ${accessToken}` },
  body: stream,
  duplex: "half",
});
```

Hosted servers must pass `clientFactory` to `createPerRequestServer`: it becomes
the session's API client provider. Without one, `getApiClient()` throws "API
client not configured" rather than falling back to a module-level client.

Hosts that run several sessions in one isolate call `requireRequestContext()`
(`createPerRequestServer` does). From then on `getApiClient()`, `getServerRef()`
and `UmbracoManagementClient` throw "outside a request context" when no store
is active, instead of falling back to `configureApiClient` / `setServerRef` /
`setCustomTransport` values that may belong to another session. Hosted start-up
also fails when `isRequestContextStoreAvailable()` is `false`.

Anything a worker registers directly on the server (`server.registerTool`,
resources, prompts) runs outside the store. Wrap its body in
`runInSessionContext(server, fn)` from `@umbraco-cms/mcp-hosted`:

```typescript
import { runInSessionContext } from "@umbraco-cms/mcp-hosted";

server.registerResource("example", "example://x", {}, (uri) =>
  runInSessionContext(server, async () => {
    const client = getApiClient<MyClient>();
    // ...
  })
);
```

`setCustomTransport`, `configureApiClient` and `setServerRef` are module-level
fallbacks for stdio, CLI and tests only. The fallback is per key: each reader
uses the module value whenever the active store has no value for its key (or
no store is active). Hosted servers no longer write them, so outside a hosted
tool call `getApiClient()` throws "API client not configured" and
`getServerRef()` throws "Server reference not set", while
`UmbracoManagementClient` falls through to the default fetch transport (which
fails unless `initializeUmbracoFetch()` was called).

## Subpath Exports

The SDK provides several subpath exports for tree-shaking:

- `@umbraco-cms/mcp-server-sdk` - Main exports
- `@umbraco-cms/mcp-server-sdk/testing` - Testing utilities
- `@umbraco-cms/mcp-server-sdk/evals` - Eval testing framework
- `@umbraco-cms/mcp-server-sdk/config` - Configuration utilities
- `@umbraco-cms/mcp-server-sdk/helpers` - Helper functions
- `@umbraco-cms/mcp-server-sdk/types` - Type definitions
- `@umbraco-cms/mcp-server-sdk/constants` - Umbraco well-known IDs
- `@umbraco-cms/mcp-server-sdk/orval` - Build-time Orval codegen helpers (not re-exported from the main entry: they import `fs`/`path`, which the hosted Worker bundle can't use)

## Requirements

- Node.js 22.23.4+, 24.22.1+ or 26.12.1+ (see [Node.js version](#nodejs-version))
- TypeScript >= 5.0
- `@anthropic-ai/claude-agent-sdk`, only if you use `@umbraco-cms/mcp-server-sdk/evals`. Install it yourself as a **devDependency** (`npm install -D @anthropic-ai/claude-agent-sdk`). The SDK deliberately does not declare it as a peer dependency: a peer link from a runtime dependency makes npm mark it `devOptional` instead of `dev` in `package-lock.json`, so SBOM tools count it as shipped, and it is licensed under Anthropic's Commercial Terms.

## Node.js version

Node.js 22.23.4+, 24.22.1+ or 26.12.1+ is required. Earlier releases are affected by [CVE-2026-111497](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases) (high: out-of-bounds write in the Brotli decoder bundled with Node.js), which Node's built-in `fetch` can reach when it decompresses a Brotli response. Upgrading Node.js is the only fix. Check your version with `node --version`.

## TLS certificates

TLS certificate verification is **on** by default. Importing the SDK does not change it.

For a **local** Umbraco (`localhost`, `127.0.0.1` or `[::1]`) with a self-signed certificate, set this in `.env`:

```
NODE_TLS_REJECT_UNAUTHORIZED=0
```

**Only use it locally.** It turns verification off for every HTTPS request the process makes, not just requests to Umbraco. Never set it for a remote site: if it is set and `UMBRACO_BASE_URL` is not local, the server prints an error to stderr and refuses to start (`npm run generate` fails the same way, before orval downloads the spec; the check is on `UMBRACO_BASE_URL`, not on orval's input URL), so the client secret is never sent over an unverified connection. To keep verification on locally, trust the development certificate instead with `NODE_EXTRA_CA_CERTS=/path/to/dev-cert.pem`, set in the MCP client's server `env` (Node reads it at startup).

## License

MIT
