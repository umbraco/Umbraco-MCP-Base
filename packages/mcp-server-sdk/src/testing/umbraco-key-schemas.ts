/**
 * Schema guard: tool schemas must accept non-RFC 4122 Umbraco keys.
 *
 * Umbraco keys are .NET GUIDs and are not always RFC 4122 UUIDs (for example
 * `000005e3-0000-0000-0000-000000000000`). A strict `z.uuid()` rejects them
 * with `-32602`. Use `z.guid()` for any field that holds an Umbraco key.
 */

import { z, ZodType } from "zod";
import type { ToolCollectionExport } from "../types/index.js";

/** Known Umbraco keys that are valid GUIDs but not RFC 4122 UUIDs. */
export const NON_RFC_UMBRACO_KEYS: readonly string[] = [
  "000005e3-0000-0000-0000-000000000000",
  "42d9a83d-5d30-5407-d6d2-be57b1161476",
];

export interface UmbracoKeySchemaOffender {
  collection: string;
  tool: string;
  direction: "input" | "output";
  /** JSON path within the schema, e.g. `$.items[].id` */
  path: string;
  /** Sample keys the node's pattern rejected */
  rejectedKeys: string[];
}

export interface UmbracoKeySchemaReport {
  offenders: UmbracoKeySchemaOffender[];
  /** Number of `format: "uuid"` nodes inspected (strict and permissive) */
  guidFieldCount: number;
}

function toJsonSchema(schema: unknown): Record<string, unknown> | undefined {
  if (!schema) return undefined;
  const zodSchema =
    schema instanceof ZodType
      ? schema
      : z.object(schema as Record<string, ZodType>);
  return z.toJSONSchema(zodSchema, {
    unrepresentable: "any",
    io: "input",
  }) as Record<string, unknown>;
}

function walk(
  node: unknown,
  path: string,
  visit: (path: string, node: Record<string, unknown>) => void
): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => walk(child, `${path}[${i}]`, visit));
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  if (obj.format === "uuid") visit(path, obj);
  for (const [key, child] of Object.entries(obj)) {
    // Keywords whose value is a map of subschemas contribute their key to the path
    if (
      (key === "properties" || key === "$defs" || key === "definitions" || key === "patternProperties") &&
      child && typeof child === "object" && !Array.isArray(child)
    ) {
      for (const [name, sub] of Object.entries(child as Record<string, unknown>)) {
        walk(sub, key === "properties" ? `${path}.${name}` : `${path}.${key}.${name}`, visit);
      }
    } else if (key === "anyOf" || key === "oneOf" || key === "allOf") {
      // Unions/nullable wrap the same location; don't add an index to the path
      for (const sub of Array.isArray(child) ? child : []) walk(sub, path, visit);
    } else if (key === "items") {
      walk(child, `${path}[]`, visit);
    } else {
      walk(child, path, visit);
    }
  }
}

/**
 * Pure scan: finds every `format: "uuid"` node in every tool's input and
 * output schema and reports those whose `pattern` rejects non-RFC Umbraco keys.
 *
 * A `format: "uuid"` node without a `pattern` is counted but not flagged (it
 * carries no stricter constraint to check). `z.guid()` emits a permissive
 * pattern; `z.uuid()` emits a strict RFC 4122 pattern and is flagged.
 */
export function findUuidFieldsRejectingUmbracoKeys(
  collections: ToolCollectionExport[]
): UmbracoKeySchemaReport {
  const offenders: UmbracoKeySchemaOffender[] = [];
  let guidFieldCount = 0;

  for (const collection of collections) {
    for (const tool of collection.tools({} as never)) {
      const sides = [
        ["input", tool.inputSchema ?? tool.schema],
        ["output", tool.outputSchema],
      ] as const;
      for (const [direction, schema] of sides) {
        walk(toJsonSchema(schema), "$", (path, node) => {
          guidFieldCount++;
          if (typeof node.pattern !== "string") return;
          const regex = new RegExp(node.pattern);
          const rejectedKeys = NON_RFC_UMBRACO_KEYS.filter((k) => !regex.test(k));
          if (rejectedKeys.length > 0) {
            offenders.push({
              collection: collection.metadata.name,
              tool: tool.name,
              direction,
              path,
              rejectedKeys,
            });
          }
        });
      }
    }
  }
  return { offenders, guidFieldCount };
}

export interface ExpectToolSchemasAcceptUmbracoKeysOptions {
  /** Minimum number of uuid-format fields that must be found (guards against a vacuous pass). Default 1. */
  minGuidFields?: number;
}

/**
 * Throws if any tool schema declares a strict `uuid()` on a field that rejects
 * non-RFC 4122 Umbraco keys, or if fewer than `minGuidFields` GUID fields were
 * found. Returns the report on success.
 */
export function expectToolSchemasAcceptUmbracoKeys(
  collections: ToolCollectionExport[],
  options: ExpectToolSchemasAcceptUmbracoKeysOptions = {}
): UmbracoKeySchemaReport {
  const { minGuidFields = 1 } = options;
  const report = findUuidFieldsRejectingUmbracoKeys(collections);

  if (report.offenders.length > 0) {
    const lines = report.offenders.map(
      (o) => `  ${o.collection}/${o.tool} ${o.direction} ${o.path} (rejects ${o.rejectedKeys.join(", ")})`
    );
    throw new Error(
      `${report.offenders.length} tool schema field(s) reject non-RFC 4122 Umbraco keys. ` +
        `Use z.guid() instead of z.uuid():\n${lines.join("\n")}`
    );
  }
  if (report.guidFieldCount < minGuidFields) {
    throw new Error(
      `Expected at least ${minGuidFields} GUID field(s) in tool schemas but found ${report.guidFieldCount}; the schema walk may be vacuous.`
    );
  }
  return report;
}
