/**
 * Schema guard: tool schemas must accept non-RFC 4122 Umbraco keys.
 *
 * Umbraco keys are .NET GUIDs and are not always RFC 4122 UUIDs (for example
 * `000005e3-0000-0000-0000-000000000000`). A strict `z.uuid()` rejects them
 * with `-32602`. Use `z.guid()` for any field that holds an Umbraco key.
 */

import type { ToolCollectionExport } from "../types/index.js";
import { toJsonSchema } from "../helpers/strict-json-schema-tools.js";
import { listAllCollectionTools } from "../cli/list-collection-tools.js";

/** A canonical RFC 4122 uuid; a pattern accepting it is treated as a GUID field. */
const CANONICAL_UUID = "550e8400-e29b-41d4-a716-446655440000";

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
  /** Number of distinct GUID fields inspected (strict and permissive) */
  guidFieldCount: number;
}

/** Keywords whose values are data, not subschemas. */
const DATA_KEYWORDS = new Set(["default", "examples", "const", "enum"]);

function patternOf(node: Record<string, unknown>): RegExp | undefined {
  if (typeof node.pattern !== "string") return undefined;
  try {
    return new RegExp(node.pattern);
  } catch {
    return undefined;
  }
}

/**
 * Strings a GUID-shaped pattern must reject: right shape but not hex, one
 * character short, and no hyphens. Stops permissive string patterns
 * (`.lowercase()`, `z.base64url()`, slug regexes) counting as GUID fields.
 */
const NON_GUID_SAMPLES = [
  "zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
  "550e8400-e29b-41d4-a716-44665544000",
  "550e8400e29b41d4a716446655440000",
];

function isGuidNode(node: Record<string, unknown>): boolean {
  if (node.format === "uuid") return true;
  const regex = patternOf(node);
  if (!regex || !regex.test(CANONICAL_UUID)) return false;
  return NON_GUID_SAMPLES.every((s) => !regex.test(s));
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
  if (isGuidNode(obj)) visit(path, obj);
  for (const [key, child] of Object.entries(obj)) {
    if (DATA_KEYWORDS.has(key)) continue;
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
 * Pure scan: finds every GUID field in every tool's input and output schema
 * and reports those whose `pattern` rejects non-RFC Umbraco keys.
 *
 * Tools are enumerated like codegen does: with a permissive user, unioned
 * across Umbraco versions, so permission- and version-gated tools are covered.
 * Each schema (classic, Mini, or raw shape) is converted for both `io: "input"`
 * and `io: "output"`, so transforms such as `z.string().pipe(z.uuid())` are
 * seen on the side that carries the uuid.
 *
 * A node is a GUID field if it has `format: "uuid"` or a `pattern` accepting a
 * canonical uuid (a strict `z.uuid()` with extra checks loses its `format`).
 * Fields are counted and reported once per tool/direction/path. A GUID field
 * without a `pattern` is counted but not flagged. `z.guid()` emits a
 * permissive pattern; `z.uuid()` a strict RFC 4122 one and is flagged.
 * `default`, `examples`, `const` and `enum` values are not walked.
 */
export function findUuidFieldsRejectingUmbracoKeys(
  collections: ToolCollectionExport[]
): UmbracoKeySchemaReport {
  const offenders: UmbracoKeySchemaOffender[] = [];
  let guidFieldCount = 0;

  for (const collection of collections) {
    const collectionName = collection.metadata.name;
    for (const tool of listAllCollectionTools(collection)) {
      const sides = [
        ["input", tool.inputSchema ?? tool.schema],
        ["output", tool.outputSchema],
      ] as const;
      for (const [direction, schema] of sides) {
        if (!schema) continue;
        // path -> rejected keys, merged across every node at that location
        const found = new Map<string, Set<string>>();
        for (const io of ["input", "output"] as const) {
          let json: Record<string, unknown> | undefined;
          try {
            json = toJsonSchema(schema, io, { unrepresentable: "any", openOutputObjects: false });
          } catch (cause) {
            throw new Error(
              `${collectionName}/${tool.name} ${direction}: could not convert schema to JSON Schema (io: ${io}): ${
                cause instanceof Error ? cause.message : String(cause)
              }`,
              { cause }
            );
          }
          walk(json, "$", (path, node) => {
            const rejected = found.get(path) ?? new Set<string>();
            found.set(path, rejected);
            const regex = patternOf(node);
            if (!regex) return;
            for (const k of NON_RFC_UMBRACO_KEYS) if (!regex.test(k)) rejected.add(k);
          });
        }
        guidFieldCount += found.size;
        for (const [path, rejected] of found) {
          if (rejected.size > 0) {
            offenders.push({
              collection: collectionName,
              tool: tool.name,
              direction,
              path,
              rejectedKeys: [...rejected],
            });
          }
        }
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
