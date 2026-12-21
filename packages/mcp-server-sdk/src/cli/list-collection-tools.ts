import type { ToolCollectionExport } from "../types/tool-collection.js";
import type { ToolDefinition } from "../types/tool-definition.js";
import { createPermissiveCodegenUser } from "./permissive-user.js";

/**
 * A version above every real Umbraco release, passed to `tools()` so codegen
 * also sees the variants a collection only lists on newer sites.
 */
export const CODEGEN_NEWEST_UMBRACO_VERSION = "999.0.0";

/**
 * Lists every tool a collection can expose, across permission and Umbraco
 * version gates. Shared by the types codegen and the testing schema guards.
 *
 * A collection may gate tools on the connected Umbraco version, so the
 * no-version ("oldest") list alone would miss newer-only tools. It is unioned
 * with a list built for a version above every gate, keyed by tool name; on a
 * clash the newest variant wins, keeping first-seen order. `tools` given as a
 * plain array is returned as-is.
 *
 * @throws If a single list repeats a tool name, or if `tools()` throws (the
 *   error names the collection and carries the original as `cause`)
 */
export function listAllCollectionTools(collection: ToolCollectionExport): ToolDefinition[] {
  if (typeof collection.tools !== "function") {
    return [...(collection.tools as ToolDefinition[])];
  }
  const permissiveUser = createPermissiveCodegenUser();
  const byName = new Map<string, ToolDefinition>();
  const variants = [undefined, { umbracoVersion: CODEGEN_NEWEST_UMBRACO_VERSION }];
  for (const options of variants) {
    let list: ToolDefinition[];
    try {
      list = (
        options
          ? collection.tools(permissiveUser as never, options)
          : collection.tools(permissiveUser as never)
      ) as ToolDefinition[];
    } catch (cause) {
      throw new Error(
        `Collection "${collection.metadata.name}": tools() threw: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    const seenInList = new Set<string>();
    for (const t of list) {
      if (seenInList.has(t.name)) {
        throw new Error(`Duplicate tool name "${t.name}" within one collection`);
      }
      seenInList.add(t.name);
      byName.set(t.name, t);
    }
  }
  return [...byName.values()];
}
