/**
 * Input-Schema Rejection Telemetry
 *
 * `@modelcontextprotocol/sdk`'s `McpServer` checks a call's `arguments`
 * against the tool's `inputSchema` in its own `tools/call` handler, by calling
 * the private instance method `validateToolInput`, *before* it invokes the
 * tool callback. When the check fails it throws
 * `McpError(InvalidParams, "Input validation error: …")` and its own `catch`
 * turns that into an `isError` result. The decorator chain
 * (`withErrorHandling → withTelemetry → …`) only runs inside the callback, so
 * without this module a schema rejection leaves no span, no metric and no
 * trace.
 *
 * `useInputValidationTelemetry` wraps that one method on the server instance.
 * The wrapper calls the original; when it throws, it re-parses the arguments
 * (failure path only) to get the Zod issues, emits one `tools/call <tool>`
 * span with `outcome=input_validation_error`, then rethrows the original
 * error untouched. Rethrowing the SDK's own `McpError` keeps the text the
 * model receives byte-identical, and the registered schema — which
 * `useDraft202012ToolSchemas` reads for `tools/list` — is never touched.
 *
 * `useStrictToolArguments` (`helpers/strict-tool-arguments.ts`) needs the same
 * method, to reject a call that parsed but had undeclared keys. Both helpers
 * share the one wrapper `installInputValidation` puts in place, and each only
 * switches its own part on. With two separate wrappers, a rejection thrown by
 * the outer one would never reach the inner one's `catch`, so whether it got a
 * span would depend on which helper ran first. The wrapper's state lives on the
 * server, not in this module, because each package entry point bundles its own
 * copy of the module: a consumer can import one helper from the main entry and
 * the other from `/helpers`.
 *
 * Privacy: like `withTelemetry`, nothing here records argument values or
 * error messages. The only detail exported is `umbraco.mcp.error.title`, built
 * from each Zod issue's *path* and *code*. Path segments the schema itself
 * names (object keys) are kept; anything the caller chose — array indexes,
 * `z.record` keys, keys under a catchall or an untyped value — is written as
 * `*`.
 *
 * v2: this overrides an SDK-internal, TS-`private` method, the same risk
 * class as reading `_registeredTools` in `strict-json-schema-tools.ts`, and is
 * guarded by a test that fails if the SDK renames or removes it. Revisit it
 * together with that ListTools override when we migrate to the v2 SDK
 * (@modelcontextprotocol/server): find v2's equivalent input-validation hook,
 * or delete this if v2 surfaces schema rejections to callers some other way.
 * The strict check runs in the same wrapper, so it needs that hook too: it has
 * to see both the raw and the parsed arguments before the handler runs, and be
 * able to refuse the call.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
  normalizeObjectSchema,
  safeParseAsync,
  type AnySchema,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { isDryRunEnabled } from "../helpers/dry-run.js";
import { getTelemetryAdapter, type SpanAttributes } from "./adapter.js";
import { TelemetryAttributes, TOOLS_CALL_METHOD, type ToolOutcome } from "./attributes.js";
import { getToolCollection, getToolSlices } from "./tool-collection-registry.js";
import {
  applyRequestTelemetryAttributes,
  prepareRequestTelemetryContext,
  TELEMETRY_CONTEXT_KEY,
  type RequestTelemetryContext,
} from "./request-context.js";

/** The outcome every span emitted here carries. */
const INPUT_VALIDATION_OUTCOME: ToolOutcome = "input_validation_error";

/** Same cap as `withTelemetry`'s problem title. */
const MAX_ERROR_TITLE_LENGTH = 100;

/** Written in place of any path segment the caller, not the schema, chose. */
const WILDCARD = "*";

/** The shape of the `RegisteredTool` the SDK hands `validateToolInput`. */
interface RegisteredToolLike {
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

type ValidateToolInput = (tool: RegisteredToolLike, args: unknown, toolName: string) => Promise<unknown>;

/**
 * Where a wrapped server keeps the state its wrapper reads. A registered
 * symbol, so every bundled copy of this module finds the same state.
 */
const STATE_KEY = Symbol.for("@umbraco-cms/mcp-server-sdk/input-validation");

/** The private surface of `McpServer` this module relies on. */
interface McpServerInternals {
  validateToolInput?: ValidateToolInput;
  [STATE_KEY]?: InputValidationState;
}

/**
 * Compares a call's raw arguments with what its schema parsed them to.
 *
 * @returns The error text to reject the call with, or `undefined` to accept it.
 */
export type ToolArgumentsCheck = (toolName: string, rawArgs: unknown, parsedArgs: unknown) => string | undefined;

/** What a server's shared wrapper does beyond the SDK's own validation. Read on every call. */
interface InputValidationState {
  /**
   * Set by `useInputValidationTelemetry`: records a span for a rejection. A
   * function rather than a flag, so the span goes to the telemetry adapter of
   * the module copy that installed telemetry, whichever copy owns the wrapper.
   */
  recordRejection?: (
    tool: RegisteredToolLike,
    toolName: string,
    parsed: { schema?: unknown; issues: readonly unknown[] } | undefined,
  ) => Promise<void>;
  /** Set by `useStrictToolArguments`: a further check on arguments the schema accepted. */
  checkArguments?: ToolArgumentsCheck;
}

/**
 * The issues to record for a call rejected for undeclared keys. The parse
 * itself succeeded, so there are no Zod issues to read. Names no key, because
 * the caller chose them.
 */
export const UNRECOGNIZED_KEYS_ISSUES: readonly unknown[] = [{ path: [], code: "unrecognized_keys" }];

/** A Zod schema's internal definition, read structurally (classic and Mini share it). */
interface ZodDefLike {
  type?: string;
  shape?: Record<string, unknown>;
  catchall?: unknown;
  valueType?: unknown;
  element?: unknown;
  items?: unknown[];
  rest?: unknown;
  innerType?: unknown;
  in?: unknown;
  out?: unknown;
  left?: unknown;
  right?: unknown;
  options?: unknown[];
  getter?: () => unknown;
}

function defOf(schema: unknown): ZodDefLike | undefined {
  return (schema as { _zod?: { def?: ZodDefLike } } | null | undefined)?._zod?.def;
}

/** Wrapper types whose own path is their inner schema's path. */
const PASS_THROUGH_TYPES = new Set([
  "optional",
  "nullable",
  "default",
  "prefault",
  "nonoptional",
  "readonly",
  "catch",
  "success",
]);

/** Unwraps optional/default/pipe/lazy wrappers down to the schema that owns the next path segment. */
function unwrap(schema: unknown): unknown {
  let current = schema;
  // Bounded: a pathological self-referencing lazy can't loop forever.
  for (let depth = 0; depth < 32; depth++) {
    const def = defOf(current);
    if (!def?.type) return current;
    if (PASS_THROUGH_TYPES.has(def.type)) {
      current = def.innerType;
    } else if (def.type === "pipe") {
      current = def.in;
    } else if (def.type === "lazy" && typeof def.getter === "function") {
      current = def.getter();
    } else {
      return current;
    }
  }
  return undefined;
}

/** Object schemas a segment could belong to: the schema itself, or each branch of a union/intersection. */
function objectCandidates(schema: unknown): unknown[] {
  const inner = unwrap(schema);
  const def = defOf(inner);
  if (!def) return [];
  if (def.type === "object") return [inner];
  if (def.type === "union" && Array.isArray(def.options)) {
    return def.options.flatMap(objectCandidates);
  }
  if (def.type === "intersection") {
    return [...objectCandidates(def.left), ...objectCandidates(def.right)];
  }
  return [];
}

/**
 * Descends one path segment.
 *
 * @returns The segment as it may be exported (the schema's own key, or `*`)
 *   and the schema the rest of the path is relative to (`undefined` once the
 *   path leaves the schema — everything below is then `*`).
 */
function step(schema: unknown, segment: PropertyKey): { label: string; next: unknown } {
  if (schema === undefined) {
    return { label: WILDCARD, next: undefined };
  }

  if (typeof segment === "string") {
    for (const candidate of objectCandidates(schema)) {
      const shape = defOf(candidate)?.shape;
      if (shape && Object.prototype.hasOwnProperty.call(shape, segment)) {
        return { label: segment, next: shape[segment] };
      }
    }
  }

  const inner = unwrap(schema);
  const def = defOf(inner);
  switch (def?.type) {
    case "record":
      return { label: WILDCARD, next: def.valueType };
    case "array":
      return { label: WILDCARD, next: def.element };
    case "tuple": {
      const index = typeof segment === "number" ? segment : Number.NaN;
      const items = def.items ?? [];
      return { label: WILDCARD, next: index < items.length ? items[index] : def.rest };
    }
    case "object":
      // A key the shape doesn't name: caller-chosen, under a catchall (or not
      // allowed at all).
      return { label: WILDCARD, next: def.catchall };
    default:
      return { label: WILDCARD, next: undefined };
  }
}

/** Renders an issue path, keeping only the keys the schema itself defines. */
function sanitizePath(schema: unknown, path: readonly PropertyKey[]): string {
  const labels: string[] = [];
  let current = schema;
  for (const segment of path) {
    const { label, next } = step(current, segment);
    labels.push(label);
    current = next;
  }
  return labels.join(".");
}

/** A Zod issue code is a fixed snake_case enum value; anything else is dropped. */
const ISSUE_CODE_PATTERN = /^[a-z_]+$/;

/**
 * Builds the exportable `path: code` summary of a failed parse.
 *
 * Only an issue's `path` (sanitised) and `code` are read — never `message`,
 * `input`, `keys`, `values` or any other field that can echo the arguments.
 */
export function summarizeInputIssues(schema: unknown, issues: readonly unknown[]): string | undefined {
  const parts: string[] = [];
  for (const issue of issues) {
    const { path, code } = (issue ?? {}) as { path?: unknown; code?: unknown };
    if (typeof code !== "string" || !ISSUE_CODE_PATTERN.test(code)) continue;
    const segments = Array.isArray(path)
      ? (path.filter((s) => typeof s === "string" || typeof s === "number") as PropertyKey[])
      : [];
    const rendered = segments.length > 0 ? `${sanitizePath(schema, segments)}: ${code}` : code;
    if (!parts.includes(rendered)) parts.push(rendered);
  }
  return parts.length > 0 ? parts.join(", ").slice(0, MAX_ERROR_TITLE_LENGTH) : undefined;
}

/**
 * Re-runs the SDK's own parse (same normalisation, same compat layer) to get
 * the Zod issues. Failure path only; never throws.
 *
 * `args` is parsed exactly as the SDK received it — no `?? {}` — so a call
 * with no `arguments` reports the same issue the SDK rejected it for.
 */
async function issuesFor(
  tool: RegisteredToolLike,
  args: unknown,
): Promise<{ schema: unknown; issues: readonly unknown[] } | undefined> {
  try {
    if (!tool.inputSchema) return undefined;
    const schema = (normalizeObjectSchema(tool.inputSchema as AnySchema) ?? tool.inputSchema) as AnySchema;
    const result = await safeParseAsync(schema, args);
    if (result.success) {
      // Rejected before the schema ran (the SDK's element-count limit, say).
      return undefined;
    }
    const issues = (result.error as { issues?: unknown } | undefined)?.issues;
    return Array.isArray(issues) ? { schema, issues } : undefined;
  } catch {
    return undefined;
  }
}

/** What a rejection span needs to know about the rejected call. */
export interface InputValidationRejection {
  toolName: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  slices?: readonly string[];
  collection?: string;
  /** The schema the issues were produced against, for path sanitising. */
  schema?: unknown;
  /** The failed parse's Zod issues, or `UNRECOGNIZED_KEYS_ISSUES`. Only `path` and `code` are read. */
  issues?: readonly unknown[];
  /** A carrier holding the request's telemetry/version values, read like a tool call's `context`. */
  context?: unknown;
}

function spanAttributes(rejection: InputValidationRejection): SpanAttributes {
  const attributes: SpanAttributes = {
    [TelemetryAttributes.MCP_METHOD_NAME]: TOOLS_CALL_METHOD,
    [TelemetryAttributes.GEN_AI_TOOL_NAME]: rejection.toolName,
    [TelemetryAttributes.READ_ONLY]: rejection.annotations?.readOnlyHint === true,
    [TelemetryAttributes.DESTRUCTIVE]: rejection.annotations?.destructiveHint === true,
    [TelemetryAttributes.DRY_RUN]: isDryRunEnabled(),
  };
  if (rejection.slices?.length) {
    attributes[TelemetryAttributes.SLICES] = rejection.slices.join(",");
  }
  if (rejection.collection) {
    attributes[TelemetryAttributes.COLLECTION] = rejection.collection;
  }
  // Same carrier `withTelemetry` reads, so tenant/region/login session are
  // spelled and filtered identically. There is no `extra` here, so no
  // `mcp.session.id`.
  applyRequestTelemetryAttributes(attributes, rejection.context);
  return attributes;
}

/**
 * Emits one `tools/call <tool>` span with
 * `outcome=input_validation_error` for a call whose arguments failed the
 * tool's input schema, or had undeclared keys on a server that rejects them.
 * Shared by the `McpServer` hook below and the SDK's in-process chained
 * connection, which validates on its own. Never throws: losing a span is
 * acceptable, changing what the caller receives is not.
 *
 * Internal to the SDK; not exported from the package.
 */
export async function recordInputValidationRejection(rejection: InputValidationRejection): Promise<void> {
  try {
    const attributes = spanAttributes(rejection);
    const title = rejection.issues ? summarizeInputIssues(rejection.schema, rejection.issues) : undefined;
    await getTelemetryAdapter().startSpan(`${TOOLS_CALL_METHOD} ${rejection.toolName}`, attributes, async (span) => {
      span.setAttribute(TelemetryAttributes.OUTCOME, INPUT_VALIDATION_OUTCOME);
      if (title !== undefined) {
        span.setAttribute(TelemetryAttributes.ERROR_TITLE, title);
      }
    });
  } catch (error) {
    console.error(`[telemetry] failed to record an input-validation rejection for ${rejection.toolName}:`, error);
  }
}

/**
 * Wraps `server.validateToolInput` once, however many helpers ask for it, and
 * returns the state that wrapper reads. With nothing set on the state, the
 * wrapper only calls the original.
 *
 * Internal to the SDK; not exported from the package.
 *
 * @returns `undefined` when the MCP SDK no longer has the method to wrap. The
 *   guard tests fail loudly on that; at runtime the caller degrades.
 */
export function installInputValidation(server: McpServer): InputValidationState | undefined {
  const internals = server as unknown as McpServerInternals;
  const installed = internals[STATE_KEY];
  if (installed) return installed;

  const original = internals.validateToolInput;
  if (typeof original !== "function") return undefined;

  const state: InputValidationState = {};

  internals.validateToolInput = async function validateToolInputShared(
    this: unknown,
    tool: RegisteredToolLike,
    args: unknown,
    toolName: string,
  ): Promise<unknown> {
    let parsedArgs: unknown;
    try {
      parsedArgs = await original.call(this, tool, args, toolName);
    } catch (error) {
      // Only the SDK's own schema rejection (`McpError(InvalidParams, …)`) is
      // a client-side outcome. Anything else — e.g. a schema transform/refine
      // that throws — is a server bug and must not be counted as one.
      // Compared by code, not `instanceof`, so a duplicate SDK copy in the
      // consumer's node_modules can't silently disable the span.
      if (state.recordRejection && isInvalidParamsError(error)) {
        await state.recordRejection(tool, toolName, await issuesFor(tool, args));
      }
      // The SDK's own error, untouched: its handler turns it into the same
      // result text it always has.
      throw error;
    }

    const rejection = state.checkArguments?.(toolName, args, parsedArgs);
    if (rejection !== undefined) {
      await state.recordRejection?.(tool, toolName, { issues: UNRECOGNIZED_KEYS_ISSUES });
      // Same error type the SDK throws, so its handler builds the same kind of
      // `isError` result.
      throw new McpError(ErrorCode.InvalidParams, rejection);
    }
    return parsedArgs;
  };
  Object.defineProperty(server, STATE_KEY, { value: state });
  return state;
}

/**
 * Makes `server` emit one `tools/call <tool>` span with
 * `umbraco.mcp.outcome=input_validation_error` whenever the MCP SDK rejects a
 * call's arguments against the tool's input schema — a rejection that happens
 * before any tool decorator runs, and is otherwise invisible to telemetry.
 * Rejections made by `useStrictToolArguments` are recorded too, in whichever
 * order the two helpers are called.
 *
 * The error the model receives and the schemas `tools/list` advertises are
 * unchanged. Call it where you call `useDraft202012ToolSchemas(server)`; the
 * order relative to `registerTool` doesn't matter.
 *
 * Idempotent: a second call on the same server is a no-op, so the first
 * call's `requestTelemetry` is the one used.
 *
 * @param server - The `McpServer` instance to instrument
 * @param requestTelemetry - This request's tenant/region/login values, for a
 *   per-request (hosted) server. Omit on stdio; spans are emitted either way.
 */
export function useInputValidationTelemetry(
  server: McpServer,
  requestTelemetry?: RequestTelemetryContext,
): void {
  const state = installInputValidation(server);
  if (!state) {
    // The SDK renamed or removed the method; the guard test fails loudly.
    // At runtime, degrade to no telemetry rather than breaking the server.
    console.error(
      "[telemetry] McpServer.validateToolInput not found; input-schema rejections will not be recorded",
    );
    return;
  }
  if (state.recordRejection) return;

  const carried = prepareRequestTelemetryContext(requestTelemetry);
  state.recordRejection = (tool, toolName, parsed) =>
    recordInputValidationRejection({
      toolName,
      annotations: tool.annotations,
      slices: getToolSlices(toolName),
      collection: getToolCollection(toolName),
      schema: parsed?.schema,
      issues: parsed?.issues,
      context: carried ? { [TELEMETRY_CONTEXT_KEY]: carried } : undefined,
    });
}

function isInvalidParamsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === ErrorCode.InvalidParams
  );
}
