/**
 * In-Process MCP Connection
 *
 * Calls tool handlers directly without spawning a child process.
 * Suitable for environments where node:child_process is unavailable
 * (e.g., Cloudflare Workers).
 *
 * Filters collections using the same tool-filtering infrastructure
 * as the main server, then invokes handlers with a minimal stub context.
 *
 * The tool list is rebuilt on every call from its arguments — the user, the
 * filter config and the caller's Umbraco version — and never cached, because
 * one connection can serve requests for sites on different versions.
 *
 * Request-scoped values (Umbraco version, telemetry) reach the chained
 * handler's `extra` from the caller's explicit `context` when given, else
 * from the active `runWithRequestContext` store. Only those two namespaced
 * keys are copied — never the caller's abort signal, session or auth info.
 *
 * The caller's request id, `sendRequest` and `sendNotification` are passed
 * through when the caller is a tool call (a proxy handler forwards its own
 * `extra`), so an elicitation from the chained handler — `requestApproval`,
 * `confirmAction` — is sent as part of the outer request and reaches the
 * real client. Without them the prompt carries `relatedRequestId:
 * "in-process"`, which no transport knows, and the call fails.
 *
 * A chained server with its own `clientFactory` runs its handler inside a
 * nested `runWithRequestContext` whose `apiClientProvider` is that factory;
 * otherwise the handler inherits the caller's store (and so its client).
 */

import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { AnyToolDefinition } from "../types/tool-definition.js";
import type { CollectionConfiguration } from "../types/collection-configuration.js";
import { DEFAULT_COLLECTION_CONFIG } from "../types/collection-configuration.js";
import { toJsonSchema, toZodSchema } from "../helpers/strict-json-schema-tools.js";
import { describeUnknownArguments } from "../helpers/strict-tool-arguments.js";
import { shouldIncludeTool } from "../tool-filtering/tool-filter.js";
import { createCollectionConfigLoader } from "../tool-filtering/collection-config-loader.js";
import type { McpConnection, McpInProcessServerConfig, FilterConfig } from "./types.js";
import { getUmbracoVersion } from "../umbraco-version/request-context.js";
import {
  recordInputValidationRejection,
  UNRECOGNIZED_KEYS_ISSUES,
} from "../telemetry/input-validation-telemetry.js";
import {
  getActiveRequestContext,
  pickCarriedRequestContext,
  runWithRequestContext,
  type CarriedRequestContext,
} from "../request-context/async-request-context.js";

interface ResolvedTool {
  tool: AnyToolDefinition;
  collectionName: string;
}

export class InProcessConnection implements McpConnection {
  private config: McpInProcessServerConfig;
  private filterConfig: FilterConfig | undefined;

  constructor(config: McpInProcessServerConfig, filterConfig?: FilterConfig) {
    this.config = config;
    this.filterConfig = filterConfig;
  }

  async listTools(context?: unknown): Promise<{
    tools: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
      outputSchema?: Record<string, unknown>;
    }>;
  }> {
    const carried = resolveCarriedRequestContext(context);
    const tools = this.getFilteredTools(getUmbracoVersion(carried));

    // `unrepresentable: "any"` so one tool with e.g. a `z.date()` field can't
    // make the whole chained server list zero tools.
    return {
      tools: tools.map(({ tool }) => {
        const outputSchema = toJsonSchema(tool.outputSchema, "output", { unrepresentable: "any" });
        return {
          name: tool.name,
          description: tool.description,
          inputSchema: toJsonSchema(inputSchemaOf(tool), "input", { unrepresentable: "any" }) ?? {
            type: "object",
            properties: {},
          },
          ...(outputSchema ? { outputSchema } : {}),
        };
      }),
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    context?: unknown,
  ): Promise<{
    content: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  }> {
    const carried = resolveCarriedRequestContext(context);
    const tools = this.getFilteredTools(getUmbracoVersion(carried));
    const match = tools.find(({ tool }) => tool.name === name);

    if (!match) {
      throw new Error(
        `Tool not found: ${name}. Available tools: ${tools.map(({ tool }) => tool.name).join(", ")}`,
      );
    }

    // Validate like McpServer does for a directly registered tool: apply
    // defaults and strip unknown keys (or reject them, when opted in), so a
    // defaulted field the advertised schema marks optional still reaches the
    // handler with its default.
    const rawSchema = inputSchemaOf(match.tool);
    let parsedArgs: unknown = args;
    if (rawSchema) {
      const schema = toZodSchema(rawSchema);
      const parsed = await schema.safeParseAsync(args ?? {});
      // The handler never runs on a rejection, so its `withTelemetry` span
      // never opens: record the rejection here, the same way
      // `useInputValidationTelemetry` does for a directly registered tool.
      // Inside the caller's span, so the redactor names it `chained/call`.
      const reject = async (issues: readonly unknown[], text: string) => {
        await recordInputValidationRejection({
          toolName: name,
          annotations: match.tool.annotations,
          slices: match.tool.slices,
          collection: match.collectionName,
          schema,
          issues,
          context: carried,
        });
        return { content: [{ type: "text", text }], isError: true };
      };
      if (!parsed.success) {
        return reject(
          parsed.error.issues,
          `Input validation error: Invalid arguments for tool ${name}: ${parsed.error.message}`,
        );
      }
      if (this.config.strictToolArguments) {
        const rejection = describeUnknownArguments(name, args, parsed.data);
        if (rejection !== undefined) {
          return reject(UNRECOGNIZED_KEYS_ISSUES, rejection);
        }
      }
      parsedArgs = parsed.data;
    }

    const extra = {
      ...carried,
      signal: new AbortController().signal,
      requestId: "in-process",
      sendNotification: async () => {},
      sendRequest: async <U>() => ({}) as U,
      ...pickCallerRequestScope(context),
    };

    const run = async (sessionValues: object) =>
      // Re-enter the store with the merged values so a chain made from inside
      // this handler sees them, not an outer store that may differ.
      (await runWithRequestContext({ ...sessionValues, ...carried }, () =>
        match.tool.handler(parsedArgs, extra),
      )) as {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: unknown;
        isError?: boolean;
      };

    // A chained server with its own clientFactory gets that client through a
    // nested store scoped to this one call — never by swapping the module
    // client, which would race across an `await` and leak across sessions.
    // Everything else (transport, server, auth, carried values) is inherited
    // from the caller's store. Without a clientFactory the caller's store is
    // inherited unchanged, so the chained handler uses the caller's client.
    const inherited = { ...getActiveRequestContext() };
    if (this.config.clientFactory) {
      return run({ ...inherited, apiClientProvider: this.config.clientFactory });
    }
    return run(inherited);
  }

  async close(): Promise<void> {
    // No-op — no child process to terminate
  }

  private getFilteredTools(umbracoVersion: string | undefined): ResolvedTool[] {
    const collectionConfig = this.buildCollectionConfig();
    const allTools: ResolvedTool[] = [];

    for (const collection of this.config.collections) {
      const tools = collection.tools(this.config.user, { umbracoVersion });
      for (const tool of tools) {
        if (
          shouldIncludeTool(tool, {
            collectionName: collection.metadata.name,
            config: collectionConfig,
          })
        ) {
          allTools.push({ tool, collectionName: collection.metadata.name });
        }
      }
    }

    return allTools;
  }

  private buildCollectionConfig(): CollectionConfiguration {
    if (!this.filterConfig && !this.config.modeRegistry) {
      return DEFAULT_COLLECTION_CONFIG;
    }

    // If we have a mode registry, use the full config loader
    if (this.config.modeRegistry) {
      const loader = createCollectionConfigLoader({
        modeRegistry: this.config.modeRegistry,
        allModeNames: this.config.allModeNames ?? this.config.modeRegistry.map((m) => m.name),
        allSliceNames: this.config.allSliceNames,
      });

      return loader.loadFromConfig({
        includeTools: this.filterConfig?.tools,
        includeToolCollections: this.filterConfig?.toolCollections,
        includeSlices: this.filterConfig?.slices,
        excludeSlices: this.filterConfig?.excludeSlices,
        toolModes: this.filterConfig?.modes,
        readonly: this.filterConfig?.readOnly,
      });
    }

    // Simple filter without mode expansion
    return {
      ...DEFAULT_COLLECTION_CONFIG,
      enabledTools: this.filterConfig?.tools ?? [],
      enabledCollections: this.filterConfig?.toolCollections ?? [],
      enabledSlices: this.filterConfig?.slices ?? [],
      disabledSlices: this.filterConfig?.excludeSlices ?? [],
      readOnly: this.filterConfig?.readOnly ?? false,
    };
  }
}

type CallerRequestScope = Partial<
  Pick<RequestHandlerExtra<ServerRequest, ServerNotification>, "requestId" | "sendRequest" | "sendNotification">
>;

/**
 * The caller's request id and its request/notification senders, when the
 * caller is a tool call. Each is taken only when it has the right type, so a
 * plain context object (or none) leaves the in-process defaults in place.
 */
function pickCallerRequestScope(context: unknown): CallerRequestScope {
  if (typeof context !== "object" || context === null) return {};
  const { requestId, sendRequest, sendNotification } = context as Record<string, unknown>;
  const scope: CallerRequestScope = {};
  if (typeof requestId === "string" || typeof requestId === "number") scope.requestId = requestId;
  if (typeof sendRequest === "function") scope.sendRequest = sendRequest as CallerRequestScope["sendRequest"];
  if (typeof sendNotification === "function") {
    scope.sendNotification = sendNotification as CallerRequestScope["sendNotification"];
  }
  return scope;
}

/** A tool's input schema, honouring the deprecated `schema` alias. */
function inputSchemaOf(tool: AnyToolDefinition): unknown {
  return tool.inputSchema ?? tool.schema;
}

/**
 * The carried request values for a chained call: the explicit caller
 * `context` when one is given, otherwise the active async store, otherwise
 * nothing. Always a fresh object holding only the namespaced keys.
 */
function resolveCarriedRequestContext(context: unknown): CarriedRequestContext {
  // Per key: an explicit value wins, the store fills whatever it lacks. A
  // proxy handler always forwards the parent `extra`, which may carry neither
  // key when the host only entered the store.
  return {
    ...pickCarriedRequestContext(getActiveRequestContext()),
    ...pickCarriedRequestContext(context),
  };
}
