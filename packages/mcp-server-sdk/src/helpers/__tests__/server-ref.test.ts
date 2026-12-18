import { jest, describe, it, expect, afterEach } from "@jest/globals";
import { fakeServer } from "./tool-harness.js";
import { setServerRef, getServerRef, clearServerRef } from "../server-ref.js";

describe("server-ref", () => {
  afterEach(() => {
    clearServerRef();
  });

  it("should throw when server ref not set", () => {
    expect(() => getServerRef()).toThrow("Server reference not set");
  });

  it("should store and return server ref", () => {
    const mockServer = fakeServer({ elicitInput: jest.fn() });
    setServerRef(mockServer);
    expect(getServerRef()).toBe(mockServer);
  });

  it("should clear server ref", () => {
    const mockServer = fakeServer({ elicitInput: jest.fn() });
    setServerRef(mockServer);
    clearServerRef();
    expect(() => getServerRef()).toThrow("Server reference not set");
  });

  it("should allow overwriting server ref", () => {
    const server1 = fakeServer({ id: 1 });
    const server2 = fakeServer({ id: 2 });
    setServerRef(server1);
    setServerRef(server2);
    expect(getServerRef()).toBe(server2);
  });
});
