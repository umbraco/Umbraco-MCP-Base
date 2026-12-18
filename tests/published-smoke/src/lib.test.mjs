import { test } from "node:test";
import assert from "node:assert/strict";
import {
  autoChannels,
  credentialsFor,
  findVersionMismatch,
  markdownSummary,
  parseChannels,
  parseListing,
  resolveChannels,
} from "./lib.mjs";

const ALL = ["lts-17", "latest", "prerelease"];

test("resolveChannels picks lts-17, latest and the newer of rc/beta", () => {
  // Real dist-tags of @umbraco-cms/mcp-editor on 08-12-2026: rc is ahead of beta.
  const tags = { "lts-17": "17.6.4", latest: "18.0.4", beta: "19.0.0-beta.2", rc: "19.0.0-rc.3", "lts-17-beta": "17.6.0-beta.9" };
  assert.deepEqual(resolveChannels(tags, ALL), [
    { channel: "lts-17", tag: "lts-17", version: "17.6.4" },
    { channel: "latest", tag: "latest", version: "18.0.4" },
    { channel: "prerelease", tag: "rc", version: "19.0.0-rc.3" },
  ]);
});

test("resolveChannels uses beta when there is no rc", () => {
  const [pre] = resolveChannels({ latest: "18.3.4", beta: "19.0.0-beta.3" }, ["prerelease"]);
  assert.deepEqual(pre, { channel: "prerelease", tag: "beta", version: "19.0.0-beta.3" });
});

test("resolveChannels skips a pre-release that is not ahead of latest", () => {
  const [pre] = resolveChannels({ latest: "19.0.0", rc: "19.0.0-rc.3" }, ["prerelease"]);
  assert.equal(pre.version, "19.0.0-rc.3");
  assert.match(pre.skip, /not ahead of latest/);
});

test("resolveChannels skips a missing tag", () => {
  const [lts, pre] = resolveChannels({ latest: "1.0.0" }, ["lts-17", "prerelease"]);
  assert.match(lts.skip, /no "lts-17" dist-tag/);
  assert.match(pre.skip, /no rc or beta/);
});

test("resolveChannels fails an lts tag on the wrong major", () => {
  const [lts] = resolveChannels({ "lts-17": "18.0.1", latest: "18.0.1" }, ["lts-17"]);
  assert.match(lts.fail, /not Umbraco 17/);
});

test("auto expands to every lts-N/sts-N tag, then latest and prerelease", () => {
  // Real dist-tags of @umbraco-cms/mcp-dev on 14-12-2026, after 19.0.0 shipped.
  const tags = { "lts-17-rc": "17.6.0-rc", beta: "19.0.0-beta.3", rc: "19.0.0-rc.2", "sts-18": "18.3.2", "lts-17": "17.8.2", latest: "19.0.0" };
  assert.deepEqual(autoChannels(tags), ["lts-17", "sts-18", "latest", "prerelease"]);
  const resolved = resolveChannels(tags, ["auto"]);
  assert.deepEqual(
    resolved.map((r) => [r.channel, r.version, r.skip ? "skip" : "run"]),
    [
      ["lts-17", "17.8.2", "run"],
      ["sts-18", "18.3.2", "run"],
      ["latest", "19.0.0", "run"],
      ["prerelease", "19.0.0-rc.2", "skip"],
    ],
  );
});

test("resolveChannels fails an sts tag on the wrong major and de-duplicates", () => {
  const resolved = resolveChannels({ "sts-18": "19.0.0", latest: "19.0.0" }, ["auto", "latest"]);
  assert.equal(resolved.length, 3);
  assert.match(resolved[0].fail, /not Umbraco 18/);
});

test("parseChannels accepts auto, latest, prerelease, lts-<major> and sts-<major>", () => {
  assert.deepEqual(parseChannels(" latest , lts-18, sts-18, auto "), ["latest", "lts-18", "sts-18", "auto"]);
  assert.throws(() => parseChannels("nightly"), /unknown channel/);
  assert.throws(() => parseChannels(" , "), /no channels/);
});

test("credentialsFor needs all three SMOKE_* values for the major", () => {
  const env = { SMOKE_BASE_URL_17: "https://a", SMOKE_CLIENT_ID_17: "id", SMOKE_CLIENT_SECRET_17: "s", SMOKE_BASE_URL_18: "https://b" };
  assert.deepEqual(credentialsFor(env, 17), { baseUrl: "https://a", clientId: "id", clientSecret: "s" });
  assert.equal(credentialsFor(env, 18), null);
  assert.equal(credentialsFor({ ...env, SMOKE_CLIENT_ID_17: "  " }, 17), null);
});

test("parseListing reads structuredContent, JSON text, arrays and items[]", () => {
  assert.deepEqual(parseListing({ structuredContent: { items: [1, 2] } }), [1, 2]);
  assert.deepEqual(parseListing({ content: [{ type: "text", text: "[]" }] }), []);
  assert.deepEqual(parseListing({ content: [{ type: "text", text: '{"total":1,"items":[{"id":"x"}]}' }] }), [{ id: "x" }]);
});

test("parseListing rejects errors and non-listings", () => {
  assert.throws(() => parseListing({ isError: true, content: [{ type: "text", text: "401" }] }), /isError: 401/);
  assert.throws(() => parseListing({ content: [{ type: "text", text: "nope" }] }), /not JSON/);
  assert.throws(() => parseListing({ structuredContent: { total: 0 } }), /items\[\]/);
  assert.throws(() => parseListing({ content: [] }), /no structuredContent/);
});

test("findVersionMismatch finds the SDK's mismatch warning", () => {
  const stderr = "starting\n⚠️ Version Mismatch: Connected to Umbraco 18.x, but this server targets Umbraco 17.x\n   This may cause...";
  assert.match(findVersionMismatch(stderr), /Connected to Umbraco 18\.x/);
  assert.equal(findVersionMismatch("⚠️ Unable to verify Umbraco version compatibility: 401"), undefined);
});

test("markdownSummary escapes pipes and newlines", () => {
  const md = markdownSummary("@x/mcp", [{ channel: "latest", version: "1.0.0", status: "FAIL", detail: "a|b\nc" }]);
  assert.match(md, /\| latest \| 1\.0\.0 \| ❌ FAIL \| a\\\|b<br>c \|/);
});
