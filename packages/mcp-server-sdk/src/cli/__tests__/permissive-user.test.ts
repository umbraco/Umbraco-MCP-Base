// packages/mcp-server-sdk/src/cli/__tests__/permissive-user.test.ts
import { describe, it, expect } from "@jest/globals";
import { createPermissiveCodegenUser } from "../permissive-user.js";

/**
 * The permissive user is typed `unknown`; this is the shape the tests probe:
 * every property reads as an array (of strings or of `{ id }` objects).
 */
type PermissiveUser = Record<string, string[] & { id: string }[]>;

const createUser = () => createPermissiveCodegenUser() as PermissiveUser;

describe("createPermissiveCodegenUser", () => {
  it("returns true for .includes on any property's array", () => {
    const user = createUser();
    expect(user.allowedSections.includes("Umb.Section.Anything")).toBe(true);
    expect(user.fallbackPermissions.includes("Custom.Permission")).toBe(true);
  });

  it("returns true for .some / .every regardless of predicate", () => {
    const user = createUser();
    expect(user.allowedSections.some((s: string) => s === "never-matches")).toBe(true);
    expect(user.fallbackPermissions.every(() => false)).toBe(true);
  });

  it("returns true for .find / .findIndex / .indexOf without enumerating values", () => {
    const user = createUser();
    expect(user.fallbackPermissions.find(() => false)).toBeTruthy();
    expect(user.fallbackPermissions.findIndex(() => false)).toBe(0);
    expect(user.fallbackPermissions.indexOf("anything")).toBe(0);
  });

  it("supports nested object predicates like userGroupIds.some(g => g.id === ADMIN_KEY)", () => {
    const user = createUser();
    const result = user.userGroupIds.some(
      (g: { id: string }) => g.id.toUpperCase() === "ADMIN-KEY",
    );
    expect(result).toBe(true);
  });

  it("returns truthy for any property access on the user object", () => {
    const user = createUser();
    expect(user.iAmANewSectionAddedTomorrow).toBeTruthy();
    expect(user.iAmANewSectionAddedTomorrow.some(() => false)).toBe(true);
  });
});
