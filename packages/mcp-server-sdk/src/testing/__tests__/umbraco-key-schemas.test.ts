import { z } from "zod";
import * as zm from "zod/mini";
import type { ToolCollectionExport } from "../../types/index.js";
import {
  NON_RFC_UMBRACO_KEYS,
  findUuidFieldsRejectingUmbracoKeys,
  expectToolSchemasAcceptUmbracoKeys,
} from "../umbraco-key-schemas.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectionOf(tool: Record<string, any>): ToolCollectionExport {
  return {
    metadata: { name: "col", displayName: "Col", description: "d" },
    tools: () => [{ name: "tool", description: "d", handler: async () => ({ content: [] }), ...tool }],
  } as unknown as ToolCollectionExport;
}

describe("umbraco key schema guard", () => {
  it("exposes non-RFC sample keys", () => {
    expect(NON_RFC_UMBRACO_KEYS).toContain("000005e3-0000-0000-0000-000000000000");
    expect(NON_RFC_UMBRACO_KEYS.length).toBeGreaterThanOrEqual(2);
  });

  it("flags a z.uuid() input field", () => {
    const { offenders, guidFieldCount } = findUuidFieldsRejectingUmbracoKeys([
      collectionOf({ inputSchema: { id: z.uuid() } }),
    ]);
    expect(guidFieldCount).toBe(1);
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toMatchObject({ collection: "col", tool: "tool", direction: "input", path: "$.id" });
  });

  it("passes a z.guid() field", () => {
    const report = expectToolSchemasAcceptUmbracoKeys([collectionOf({ inputSchema: { id: z.guid() } })]);
    expect(report.guidFieldCount).toBe(1);
    expect(report.offenders).toEqual([]);
  });

  it("finds nested objects, arrays, optional and nullable fields", () => {
    const { offenders, guidFieldCount } = findUuidFieldsRejectingUmbracoKeys([
      collectionOf({
        inputSchema: {
          parent: z.object({ child: z.object({ id: z.uuid() }) }),
          ids: z.array(z.uuid()),
          opt: z.uuid().optional(),
          nul: z.uuid().nullable(),
          fine: z.guid().optional(),
        },
      }),
    ]);
    expect(guidFieldCount).toBe(5);
    expect(offenders.map((o) => o.path).sort()).toEqual(
      ["$.ids[]", "$.nul", "$.opt", "$.parent.child.id"].sort()
    );
  });

  it("checks output schemas (object and raw shape)", () => {
    const a = findUuidFieldsRejectingUmbracoKeys([
      collectionOf({ outputSchema: z.object({ items: z.array(z.object({ id: z.uuid() })) }) }),
    ]);
    expect(a.offenders).toHaveLength(1);
    expect(a.offenders[0]).toMatchObject({ direction: "output", path: "$.items[].id" });
    const b = findUuidFieldsRejectingUmbracoKeys([collectionOf({ outputSchema: { id: z.uuid() } })]);
    expect(b.offenders).toHaveLength(1);
  });

  it("throws a descriptive error listing offenders", () => {
    expect(() =>
      expectToolSchemasAcceptUmbracoKeys([collectionOf({ inputSchema: { id: z.uuid() } })])
    ).toThrow(/col\/tool input \$\.id/);
  });

  it("fails when fewer GUID fields than minGuidFields are found (vacuous guard)", () => {
    const c = collectionOf({ inputSchema: { name: z.string() } });
    expect(() => expectToolSchemasAcceptUmbracoKeys([c])).toThrow(/vacuous/);
    expect(() => expectToolSchemasAcceptUmbracoKeys([c], { minGuidFields: 0 })).not.toThrow();
    expect(() =>
      expectToolSchemasAcceptUmbracoKeys([collectionOf({ inputSchema: { id: z.guid() } })], { minGuidFields: 2 })
    ).toThrow(/at least 2/);
  });

  describe("tool enumeration", () => {
    const toolOf = (name: string, inputSchema: unknown) => ({
      name,
      description: "d",
      inputSchema,
      handler: async () => ({ content: [] }),
    });
    const withTools = (tools: unknown) =>
      ({ metadata: { name: "col", displayName: "Col", description: "d" }, tools }) as unknown as ToolCollectionExport;

    it("includes permission-gated tools", () => {
      const c = withTools((user: { allowedSections: string[] }) =>
        user.allowedSections.includes("settings") ? [toolOf("gated", { id: z.uuid() })] : []
      );
      expect(findUuidFieldsRejectingUmbracoKeys([c]).offenders.map((o) => o.tool)).toEqual(["gated"]);
    });

    it("includes version-gated tools", () => {
      const c = withTools((_u: unknown, options?: { umbracoVersion?: string }) =>
        options?.umbracoVersion ? [toolOf("newer", { id: z.uuid() })] : []
      );
      expect(findUuidFieldsRejectingUmbracoKeys([c]).offenders.map((o) => o.tool)).toEqual(["newer"]);
    });

    it("accepts tools given as an array", () => {
      const c = withTools([toolOf("arr", { id: z.uuid() })]);
      expect(findUuidFieldsRejectingUmbracoKeys([c]).offenders).toHaveLength(1);
    });

    it("names the collection when tools() throws", () => {
      const c = withTools(() => {
        throw new Error("boom");
      });
      expect(() => findUuidFieldsRejectingUmbracoKeys([c])).toThrow(/Collection "col".*boom/);
    });
  });

  describe("schema coverage", () => {
    it("flags z.string().pipe(z.uuid()) input", () => {
      const { offenders } = findUuidFieldsRejectingUmbracoKeys([
        collectionOf({ inputSchema: { id: z.string().pipe(z.uuid()) } }),
      ]);
      expect(offenders).toHaveLength(1);
      expect(offenders[0]).toMatchObject({ direction: "input", path: "$.id" });
    });

    it("flags z.uuid().regex(...) once, even though format is lost", () => {
      const { offenders, guidFieldCount } = findUuidFieldsRejectingUmbracoKeys([
        collectionOf({ inputSchema: { id: z.uuid().regex(/^0/) } }),
      ]);
      expect(guidFieldCount).toBe(1);
      expect(offenders).toHaveLength(1);
    });

    it("does not treat an unrelated pattern as a GUID field", () => {
      const { guidFieldCount } = findUuidFieldsRejectingUmbracoKeys([
        collectionOf({ inputSchema: { s: z.string().regex(/^0/) } }),
      ]);
      expect(guidFieldCount).toBe(0);
    });

    it("does not treat permissive string patterns as GUID fields", () => {
      const { guidFieldCount, offenders } = findUuidFieldsRejectingUmbracoKeys([
        collectionOf({
          inputSchema: {
            lower: z.string().lowercase(),
            b64: z.base64url(),
            slug: z.string().regex(/^[a-z0-9-]+$/),
            hex: z.hex(),
            nonSpace: z.string().regex(/^[^\s]+$/),
          },
        }),
      ]);
      expect(guidFieldCount).toBe(0);
      expect(offenders).toHaveLength(0);
    });

    it("accepts a full Zod Mini object schema", () => {
      const { offenders } = findUuidFieldsRejectingUmbracoKeys([
        collectionOf({ inputSchema: zm.object({ id: zm.uuid() }) }),
      ]);
      expect(offenders).toHaveLength(1);
    });

    it("names collection/tool/direction when conversion fails", () => {
      expect(() =>
        findUuidFieldsRejectingUmbracoKeys([collectionOf({ inputSchema: "nope" })])
      ).toThrow(/col\/tool input/);
    });

    it("does not walk default values", () => {
      const { guidFieldCount } = findUuidFieldsRejectingUmbracoKeys([
        collectionOf({
          inputSchema: {
            o: z.object({ a: z.string() }).default({ a: "x", format: "uuid" } as never),
            p: z.any().default({ format: "uuid", pattern: "^x" }),
          },
        }),
      ]);
      expect(guidFieldCount).toBe(0);
    });
  });

  it("z.guid() accepts every NON_RFC_UMBRACO_KEYS entry", () => {
    for (const key of NON_RFC_UMBRACO_KEYS) expect(z.guid().safeParse(key).success).toBe(true);
  });
});
