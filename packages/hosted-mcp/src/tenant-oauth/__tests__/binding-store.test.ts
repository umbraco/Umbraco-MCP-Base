import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import {
  putClientBinding,
  hasClientBinding,
  getClientTenant,
  revokeClient,
} from "../binding-store.js";

function createMockKV() {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key) ?? null),
    put: jest.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: jest.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

describe("binding-store", () => {
  let kv: ReturnType<typeof createMockKV>;

  beforeEach(() => {
    kv = createMockKV();
  });

  describe("putClientBinding", () => {
    it("writes both forward and reverse keys", async () => {
      await putClientBinding(kv, "tenant-a", "client-123");
      expect(kv.store.has("at:tenant-a:client:client-123")).toBe(true);
      expect(kv.store.get("client:client-123:tenant")).toBe("tenant-a");
    });

    it("forward record contains a creation timestamp", async () => {
      const before = Date.now();
      await putClientBinding(kv, "tenant-a", "client-123");
      const fwd = JSON.parse(kv.store.get("at:tenant-a:client:client-123")!);
      expect(fwd.createdAt).toBeGreaterThanOrEqual(before);
    });
  });

  describe("hasClientBinding", () => {
    it("returns true when forward key exists", async () => {
      await putClientBinding(kv, "tenant-a", "client-123");
      expect(await hasClientBinding(kv, "tenant-a", "client-123")).toBe(true);
    });

    it("returns false when client is bound to a different tenant", async () => {
      await putClientBinding(kv, "tenant-a", "client-123");
      expect(await hasClientBinding(kv, "tenant-b", "client-123")).toBe(false);
    });

    it("returns false for unknown client_id", async () => {
      expect(await hasClientBinding(kv, "tenant-a", "unknown")).toBe(false);
    });
  });

  describe("getClientTenant", () => {
    it("returns the alias the client is bound to", async () => {
      await putClientBinding(kv, "tenant-a", "client-123");
      expect(await getClientTenant(kv, "client-123")).toBe("tenant-a");
    });

    it("returns null for unbound client", async () => {
      expect(await getClientTenant(kv, "unbound")).toBeNull();
    });
  });

  describe("revokeClient", () => {
    it("removes both forward and reverse keys", async () => {
      await putClientBinding(kv, "tenant-a", "client-123");
      await revokeClient(kv, "client-123");
      expect(kv.store.has("at:tenant-a:client:client-123")).toBe(false);
      expect(kv.store.has("client:client-123:tenant")).toBe(false);
    });

    it("is a no-op when client is not bound", async () => {
      await expect(revokeClient(kv, "unknown")).resolves.toBeUndefined();
    });
  });

  describe("isolation", () => {
    it("binding for tenant A does not leak to tenant B", async () => {
      await putClientBinding(kv, "a", "shared-id");
      expect(await hasClientBinding(kv, "a", "shared-id")).toBe(true);
      expect(await hasClientBinding(kv, "b", "shared-id")).toBe(false);
    });
  });
});
