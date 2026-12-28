/**
 * Guards against `z.uuid()` on fields that hold Umbraco keys, which are not
 * always RFC 4122 UUIDs (e.g. 000005e3-0000-0000-0000-000000000000).
 * Use `z.guid()` instead.
 */

import { expectToolSchemasAcceptUmbracoKeys } from "@umbraco-cms/mcp-server-sdk/testing";
import { collections } from "../collections.js";

describe("tool schemas accept non-RFC 4122 Umbraco keys", () => {
  it("declares no strict uuid() on any input or output field", () => {
    expectToolSchemasAcceptUmbracoKeys(collections, { minGuidFields: 1 });
  });
});
