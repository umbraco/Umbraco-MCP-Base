import { describe, it, expect } from "@jest/globals";
import { INSPECTOR_PACKAGE, SUPPORTED_INSPECTOR_VERSION } from "../inspector.js";

describe("MCP Inspector pinning", () => {
  it("pins the npx package to the supported version", () => {
    expect(SUPPORTED_INSPECTOR_VERSION).toBe("1.0.1");
    expect(INSPECTOR_PACKAGE).toBe("@modelcontextprotocol/inspector@1.0.1");
  });
});
