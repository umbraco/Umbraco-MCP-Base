import { jest } from "@jest/globals";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { setupMswServer } from "../test-environment.js";

const server = setupServer(
  http.get("http://mocked.test/ok", () => HttpResponse.json({ ok: true }))
);
setupMswServer(server);

describe("setupMswServer", () => {
  it("serves handled requests", async () => {
    const response = await fetch("http://mocked.test/ok");
    expect(await response.json()).toEqual({ ok: true });
  });

  // msw 3 renamed `onUnhandledRequest` to `onUnhandledFrame` and silently
  // ignores the old key, which turned this default into a warning: the
  // request then goes out to the real network instead of being blocked.
  it("blocks an unhandled request by default instead of letting it through", async () => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const error = await fetch("http://mocked.test/not-mocked").then(
        () => undefined,
        (err: Error) => err
      );
      // Blocked by msw, not a DNS failure from a request that got through.
      expect(String(error?.cause)).toContain("[MSW]");
      expect(consoleWarn).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
      consoleWarn.mockRestore();
    }
  });
});
