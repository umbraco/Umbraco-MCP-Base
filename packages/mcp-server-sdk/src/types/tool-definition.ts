/**
 * Tool Definition Types
 *
 * Core type definitions for MCP tools.
 */

import { ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ZodRawShape, ZodType } from "zod";

/**
 * MCP tool annotations provide metadata about tool behavior.
 * These are advisory hints that help clients understand tool characteristics.
 */
export interface ToolAnnotations {
  /** Human-readable title for the tool (optional, defaults to name) */
  title?: string;
  /** Indicates if the tool does not modify its environment (defaults to false if not specified) */
  readOnlyHint?: boolean;
  /** Suggests whether the tool may perform destructive updates */
  destructiveHint?: boolean;
  /** Shows if calling the tool multiple times with the same arguments has the same effect */
  idempotentHint?: boolean;
  /** Specifies if the tool interacts with external systems (always true for API-based tools) */
  openWorldHint: boolean;
}

/**
 * Generic user model interface for tool enablement checks.
 * Implement this interface to provide user context to tool enabled checks.
 * Any user model with these optional properties can be used.
 */
export interface UserModel {
  /** Unique identifier for the user */
  id?: string;
  /** User's display name */
  name?: string;
  /** User's email address */
  email?: string;
  /** User's groups or roles */
  groups?: Array<{ id?: string; name?: string }>;
}

/**
 * Base tool slice names - minimal set for common operations.
 * Extend these in your project with domain-specific slices.
 *
 * @example
 * ```typescript
 * // In your project's slice-registry.ts
 * import { baseSliceNames } from "@umbraco-cms/mcp-server-sdk";
 *
 * export const toolSliceNames = [
 *   ...baseSliceNames,
 *   'publish', 'recycle-bin', 'move', 'copy',  // Add your slices
 * ] as const;
 * ```
 */
export const baseSliceNames = [
  'create', 'read', 'update', 'delete', 'list',
] as const;

/**
 * Base slice name type.
 */
export type BaseSliceName = typeof baseSliceNames[number];

/**
 * All base slice names including 'other' catch-all.
 */
export const allBaseSliceNames: readonly string[] = [...baseSliceNames, 'other'];

/**
 * Core tool definition interface.
 *
 * @typeParam InputArgs - Zod schema shape for input parameters
 * @typeParam OutputArgs - Zod schema for output validation
 * @typeParam TUser - User model type for enabled checks (defaults to any for maximum flexibility)
 */
export interface ToolDefinition<
  InputArgs extends undefined | ZodRawShape = undefined,
  OutputArgs extends undefined | ZodRawShape | ZodType = undefined,
  // Public default: a collection typed against its own user model must stay
  // assignable where the user type isn't known, which `unknown` would break.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  TUser = any
> {
  /** Unique tool name */
  name: string;
  /** Tool description for LLM understanding */
  description: string;
  /** Input parameter schema (Zod shape) */
  inputSchema?: InputArgs;
  /** @deprecated Use inputSchema instead - kept for backwards compatibility */
  schema?: InputArgs;
  /** Optional output schema for structured responses (supports objects, arrays, primitives) */
  outputSchema?: OutputArgs;
  /** Tool handler function */
  handler: ToolCallback<InputArgs>;
  /** Optional function to dynamically enable/disable the tool based on user context */
  enabled?: (user: TUser) => boolean;
  /**
   * Names of chained MCP tools this tool delegates to. When the registering
   * server has gathered an `availableChainedTools` set (typically by calling
   * `tools/list` against each connected chained server), `shouldIncludeTool`
   * skips this tool if any dep is missing. The chained server's own
   * authorization filtering (its `tools(user)` factories and per-tool
   * `enabled` predicates) is therefore the source of truth for what this
   * wrapper can actually run as the authenticated user.
   *
   * Leaving this empty registers the tool unconditionally, regardless of
   * which chained tools are available.
   */
  chainedDeps?: readonly string[];
  /** Explicit slice assignment for categorization (empty array = always included) */
  slices: string[];
  /** Optional annotations for tool behavior hints */
  annotations?: Partial<ToolAnnotations>;
  /** Override cursor pagination page size (default: 50). Only used on tools with skip/take params. */
  pageSize?: number;
  /** @deprecated Use annotations.readOnlyHint instead - kept for backwards compatibility */
  isReadOnly?: boolean;
  /**
   * Forwarded verbatim to the MCP `tools/list` entry's `_meta` field when
   * present. The host registration loop omits the key when this is undefined
   * — set to an empty object to surface `_meta: {}` explicitly if you need
   * to. Used for host-specific extensions like OpenAI's `openai/fileParams`
   * (names the top-level input fields the host should treat as file
   * uploads).
   *
   * @example
   * ```typescript
   * _meta: { "openai/fileParams": ["file"] }
   * ```
   */
  _meta?: Record<string, unknown>;
}

/**
 * A tool with any input and output schema, for code that handles tools
 * generically (registration, introspection, filtering). `any` is required:
 * a tool's handler takes its own parsed input, so no `unknown`-based form of
 * `ToolDefinition` accepts every tool. Internal; not exported from the package.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyToolDefinition<TUser = any> = ToolDefinition<any, any, TUser>;
