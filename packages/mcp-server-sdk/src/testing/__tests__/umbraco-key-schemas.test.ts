import { z } from "zod";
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
});
