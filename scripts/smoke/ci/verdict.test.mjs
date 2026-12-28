import { test } from "node:test";
import assert from "node:assert/strict";
import { judge, planConfirm } from "./verdict.mjs";

const legs = [{ id: "dev-jest-1of6" }, { id: "editor-e2e" }];
const verdicts = (...passed) => judge(legs, new Set(passed)).map((r) => [r.verdict, r.ok]);

test("a clean run confirms nothing and passes", () => {
  const passed = new Set(["first-dev-jest-1of6-new", "first-editor-e2e-new"]);
  assert.deepEqual(planConfirm(legs, passed), []);
  assert.deepEqual(judge(legs, passed).map((r) => r.verdict), ["pass", "pass"]);
});

test("a failed leg is confirmed with both SDKs", () => {
  assert.deepEqual(planConfirm(legs, new Set(["first-editor-e2e-new"])), [
    { id: "dev-jest-1of6", sdk: "new" },
    { id: "dev-jest-1of6", sdk: "released" },
  ]);
});

test("verdicts", () => {
  const rest = "first-editor-e2e-new";
  assert.deepEqual(verdicts(rest, "confirm-dev-jest-1of6-released")[0], ["regression", false]);
  assert.deepEqual(verdicts(rest)[0], ["inconclusive", false]);
  assert.deepEqual(verdicts(rest, "confirm-dev-jest-1of6-new")[0], ["flaky", true]);
  assert.deepEqual(verdicts(rest, "confirm-dev-jest-1of6-new", "confirm-dev-jest-1of6-released")[0], ["flaky", true]);
});
