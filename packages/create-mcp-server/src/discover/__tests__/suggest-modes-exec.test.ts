/**
 * suggestModesWithLlm runs the Claude CLI without a shell, so text from the
 * OpenAPI spec (title, tags) reaches it as a plain argument.
 */

import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const mockExecFileSync = jest.fn<(...args: unknown[]) => string>();
const mockExecSync = jest.fn();
jest.unstable_mockModule("node:child_process", () => ({
  execFileSync: mockExecFileSync,
  execSync: mockExecSync,
  default: { execFileSync: mockExecFileSync, execSync: mockExecSync },
}));

const { suggestModesWithLlm } = await import("../suggest-modes.js");

const groups = [
  { tag: "Product", operations: [{}, {}], sliceCounts: { read: 2 } },
] as unknown as Parameters<typeof suggestModesWithLlm>[0];

describe("suggestModesWithLlm", () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
    mockExecSync.mockReset();
  });

  it("passes the prompt to claude as an argument, never through a shell", async () => {
    mockExecFileSync.mockReturnValue(
      '[{"name":"all","displayName":"All","description":"Everything","collections":["product"]}]'
    );
    const title = 'API $(touch /tmp/x) `id` "quoted"';

    const modes = await suggestModesWithLlm(groups, title);

    expect(mockExecSync).not.toHaveBeenCalled();
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    const [file, args] = mockExecFileSync.mock.calls[0] as [string, string[]];
    expect(file).toBe("claude");
    expect(args[0]).toBe("-p");
    expect(args[1]).toContain(`"${title}"`);
    expect(modes).toEqual([
      { name: "all", displayName: "All", description: "Everything", collections: ["product"] },
    ]);
  });

  it("returns null when the claude CLI is unavailable", async () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error("claude not found");
    });

    expect(await suggestModesWithLlm(groups, "API")).toBeNull();
  });
});
