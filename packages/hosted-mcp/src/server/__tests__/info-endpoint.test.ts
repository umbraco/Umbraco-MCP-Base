/**
 * /info must not 500 when a collection's `tools()` needs a user (#495).
 * Such collections report `toolCount: null`; others keep their real count.
 */

import { describe, expect, it } from "@jest/globals";
import { createDefaultHandler, type HostedMcpServerOptions } from "../worker-entry.js";
import type { HostedMcpEnv } from "../../types/env.js";

type DefaultFetch = (req: Request, env: HostedMcpEnv) => Promise<Response>;
type Collection = HostedMcpServerOptions["collections"][number];

function makeCollection(name: string, tools: () => unknown[]): Collection {
  return {
    metadata: { name, displayName: name, description: name, dependencies: [] },
    tools: () => tools(),
  } as unknown as Collection;
}

const needsUser = () =>
  makeCollection("needs-user", () => {
    throw new TypeError("Cannot read properties of undefined (reading 'allowedSections')");
  });
const plain = () => makeCollection("plain", () => [{}, {}]);

function makeEnv(): HostedMcpEnv {
  return {
    UMBRACO_BASE_URL: "https://single.example.com",
    UMBRACO_OAUTH_CLIENT_ID: "test",
    COOKIE_ENCRYPTION_KEY: "00".repeat(32),
    OAUTH_KV: {} as KVNamespace,
    MCP_AGENT: {} as DurableObjectNamespace,
    OAUTH_PROVIDER: {} as HostedMcpEnv["OAUTH_PROVIDER"],
    ENABLE_INFO_ENDPOINT: "true",
  };
}

function makeOptions(extra: Partial<HostedMcpServerOptions> = {}): HostedMcpServerOptions {
  return {
    name: "test-mcp",
    version: "0.0.0",
    collections: [plain(), needsUser()],
    modeRegistry: [],
    allModeNames: [],
    allSliceNames: [],
    chainedServers: [
      {
        name: "cms",
        displayName: "CMS",
        collections: [plain(), needsUser()],
        allModeNames: [],
      },
    ],
    ...extra,
  } as unknown as HostedMcpServerOptions;
}

async function getInfo(options: HostedMcpServerOptions) {
  const handler = createDefaultHandler(options) as unknown as { fetch: DefaultFetch };
  const response = await handler.fetch(new Request("https://worker.example.com/info"), makeEnv());
  expect(response.status).toBe(200);
  return (await response.json()) as {
    collections: { name: string; toolCount: number | null }[];
    chainedServers: { collections: { name: string; toolCount: number | null }[] }[];
  };
}

describe("/info toolCount when tools() throws without a user", () => {
  const expected = [
    { name: "plain", displayName: "plain", toolCount: 2 },
    { name: "needs-user", displayName: "needs-user", toolCount: null },
  ];

  it("single-site: null for own and chained collections, 200 response", async () => {
    const body = await getInfo(makeOptions());
    expect(body.collections).toEqual(expected);
    expect(body.chainedServers[0].collections).toEqual(expected);
  });

  it("multi-site: null for own and chained collections, 200 response", async () => {
    const body = await getInfo(
      makeOptions({
        multiSite: {
          sites: [
            {
              id: "a",
              displayName: "A",
              baseUrl: "https://a.example.com",
              oauthClientId: "c",
            },
          ],
        },
      }),
    );
    expect(body.collections).toEqual(expected);
    expect(body.chainedServers[0].collections).toEqual(expected);
  });
});
