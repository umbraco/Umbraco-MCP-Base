/**
 * Strict Tool Arguments
 *
 * A plain `z.object` strips keys it doesn't declare, so a tool call with a
 * misremembered key (`mandatory` for `required`) succeeds without that part of
 * its input, and the caller never learns. This is the opt-in that rejects such
 * a call instead, before the handler runs, naming the keys so the model can
 * correct itself.
 *
 * A rejection rather than a warning, because a warning comes too late for a
 * write: the item is already saved, and a retry creates a second one.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { findStrippedArgKeys } from "../cli/stripped-arg-keys.js";
import { installInputValidation } from "../telemetry/input-validation-telemetry.js";

/** How many unknown keys an error names before it only counts the rest. */
const MAX_LISTED_KEYS = 10;

/**
 * Longest key path an error names in full. The caller chooses the keys, so
 * without this a few huge key names would all go back into the model's context.
 */
const MAX_PATH_LENGTH = 100;

function truncatePath(path: string): string {
  return path.length > MAX_PATH_LENGTH ? `${path.slice(0, MAX_PATH_LENGTH)}…` : path;
}

/**
 * Builds the error text for a call whose arguments had keys the tool's input
 * schema dropped. Used for direct calls and in-process chained calls alike, so
 * both reject the same calls with the same text (the MCP SDK adds its
 * `MCP error -32602:` prefix to a direct call's). Names key paths only,
 * never argument values, and cuts each path to 100 characters.
 *
 * Internal to the SDK; not exported from the package.
 *
 * @param rawArgs - The arguments as the caller sent them
 * @param parsedArgs - The result of parsing them with the tool's input schema
 * @returns The error text, or `undefined` when every key was accepted
 */
export function describeUnknownArguments(
  toolName: string,
  rawArgs: unknown,
  parsedArgs: unknown,
): string | undefined {
  const keys = findStrippedArgKeys(rawArgs, parsedArgs);
  if (keys.length === 0) return undefined;

  const listed = keys.slice(0, MAX_LISTED_KEYS).map(truncatePath).join(", ");
  const rest = keys.length - MAX_LISTED_KEYS;
  return (
    `Input validation error: Invalid arguments for tool ${toolName}: ` +
    `unknown argument(s) not in the input schema: ${listed}${rest > 0 ? ` and ${rest} more` : ""}. ` +
    "The tool was not run."
  );
}

/**
 * Makes `server` reject a tool call that has an argument key the tool's input
 * schema doesn't declare, at any depth, instead of dropping the key and going
 * ahead. The caller gets an `isError` result naming each unknown key, and the
 * handler never runs.
 *
 * Keys the schema accepts through `z.record` or a passthrough object are not
 * unknown. The check looks for keys missing from the parsed arguments, so two
 * kinds of schema are a poor fit, because their valid calls can be rejected
 * too: one that renames keys with a transform, and a union where an earlier
 * option also matches and drops a key only a later option declares. A tool registered without an `inputSchema` is not checked.
 *
 * Works together with `useInputValidationTelemetry`, in either order: each
 * rejection is then recorded as one `input_validation_error` span. Idempotent,
 * and the order relative to `registerTool` doesn't matter.
 *
 * In-process chained servers validate on their own; opt those in with
 * `strictToolArguments` on their config.
 *
 * @param server - The `McpServer` instance to make strict
 */
export function useStrictToolArguments(server: McpServer): void {
  const state = installInputValidation(server);
  if (!state) {
    // The SDK renamed or removed the method; the guard test fails loudly.
    console.error(
      "[strict-tool-arguments] McpServer.validateToolInput not found; unknown tool arguments will not be rejected",
    );
    return;
  }
  state.checkArguments = describeUnknownArguments;
}
