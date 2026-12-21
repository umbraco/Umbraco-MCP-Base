---
name: mcp-patterns
description: Load MCP development patterns and best practices for building tools with the @umbraco-cms/mcp-server-sdk. Use when starting tool development or needing pattern reference.
---

# MCP Development Patterns

This skill loads comprehensive patterns for building MCP tools using the `@umbraco-cms/mcp-server-sdk`.

## When to Use

Use this skill when:
- Starting to create new MCP tools
- Needing a reference for tool patterns
- Understanding how to use the toolkit helpers
- Setting up a new MCP server project

## Core Architecture

### Tool Definition Pattern

All tools follow this structure:

```typescript
import {
  withStandardDecorators,
  executeGetApiCall,
  executeVoidApiCall,
  createToolResult,
  CAPTURE_RAW_HTTP_RESPONSE,
  ToolDefinition,
} from "@umbraco-cms/mcp-server-sdk";

const MyTool = {
  name: "tool-name",
  description: "What the tool does",
  inputSchema: zodSchema.shape,
  outputSchema: responseSchema,  // For GET operations
  slices: ["read"],              // Categorization
  annotations: {
    readOnlyHint: true,          // For GET
    destructiveHint: true,       // For DELETE
    idempotentHint: true,        // For PUT
  },
  handler: async (params) => {
    // Implementation
  },
} satisfies ToolDefinition<...>;

export default withStandardDecorators(MyTool);
```

### API Client Configuration

Configure once at server startup:

```typescript
import { configureApiClient } from "@umbraco-cms/mcp-server-sdk";
import { getMyAPI } from "./api/generated/myApi.js";

configureApiClient(() => getMyAPI());
```

## Helper Functions

### executeGetApiCall
For GET operations that return data:
```typescript
return executeGetApiCall<ReturnType<Client["method"]>, Client>(
  (client) => client.method(params, CAPTURE_RAW_HTTP_RESPONSE)
);
```

### executeVoidApiCall
For DELETE/PUT operations that return void:
```typescript
return executeVoidApiCall<Client>(
  (client) => client.deleteItem(id, CAPTURE_RAW_HTTP_RESPONSE)
);
```

To give a void tool an output schema (so generated tool types say `output: {}`, not `unknown`), declare `outputSchema: emptyOutputShape` and keep calling `executeVoidApiCall`. `withStandardDecorators` adds `structuredContent: {}` on success. If you compose your own decorator stack instead of using `withStandardDecorators`, include `withEmptyOutput` (closest to the handler), or these tools fail MCP output validation.

### createToolResult / createToolResultError
For custom responses (typically CREATE operations):
```typescript
if (response.status === 201) {
  return createToolResult({ success: true, id: extractedId });
} else {
  return createToolResultError(response.data);
}
```

## Slices (Tool Categorization)

Tools are categorized by operation type:
- `read` - GET operations
- `create` - POST create operations
- `update` - PUT operations
- `delete` - DELETE operations
- `search` - Search/filter operations

## Annotations Reference

| Operation | readOnlyHint | destructiveHint | idempotentHint |
|-----------|--------------|-----------------|----------------|
| GET       | ✅           | ❌              | ❌             |
| DELETE    | ❌           | ✅              | ❌             |
| POST      | ❌           | ❌              | ❌             |
| PUT       | ❌           | ❌              | ✅             |

**Important**: DELETE is NOT idempotent (2nd call returns 404).

## Schema Flattening for Nested Reference Objects

Umbraco APIs wrap references to other entities in a nested object — most commonly
`parent: { id }` or `parent: { path }`. Never expose that shape to the LLM: accept a flat
scalar (`parentId`, `path`) and rebuild the nested object inside the handler. See
`references/schema-flattening.md` for the full pattern, the when-to-apply matrix, and the rules.

## Identifiers

Any field holding an Umbraco key — entity and type keys, block `contentKey` / `areaKey`,
parent/target IDs, `ids` arrays — uses `z.guid()`, in input **and** output schemas.

Umbraco keys are GUID-shaped (`8-4-4-4-12` hex) but not always RFC 4122 UUIDs. Sequential IDs
like `000005e3-0000-0000-0000-000000000000` and hash-derived keys from `string.ToGuid()` /
`int.ToGuid()` typically have version/variant nibbles that `z.uuid()` rejects. In an input
schema the call fails with `-32602` before it reaches Umbraco; in an output schema it fails
*after* Umbraco has processed the request, so a successful create/update is reported as an error.

```typescript
parentId: z.guid().optional().describe("ID of the parent folder. Omit for the root."),
```

- `z.uuid()` is only for values that must be RFC 4122 and never come from Umbraco.
- `z.guid()` still rejects malformed input: non-hex text, missing dashes, wrong length.

## Project Structure

```
src/
├── api/
│   ├── client.ts           # API client with mock support
│   ├── openapi.yaml        # OpenAPI spec
│   └── generated/          # Orval-generated client + Zod schemas
├── tools/
│   └── {entity}/
│       ├── get/
│       ├── post/
│       ├── put/
│       ├── delete/
│       └── index.ts        # Collection export
└── index.ts                # MCP server entry
```

## Orval Code Generation

Generate client and Zod schemas from OpenAPI:
```bash
npm run generate
```

Configuration in `orval.config.ts`:
- Generates TypeScript client (configurable via `client` option)
- Generates Zod schemas for validation
- Uses custom mutator for authentication

## Best Practices

1. **Use Zod schemas** from generated code for type safety
2. **Hide UUID generation** - create internally, don't expect LLM to provide
3. **Clear descriptions** - tools should be self-documenting
4. **Consistent naming** - follow `{action}-{entity}` pattern
5. **Error handling** - `withStandardDecorators` handles errors automatically
6. **Flatten nested reference objects** - accept `parentId` / `path`, rebuild `parent: { id }` /
   `parent: { path }` in the handler (see [Schema Flattening](#schema-flattening-for-nested-reference-objects) above, or `references/schema-flattening.md` for the full pattern)
