#!/usr/bin/env node
/**
 * Turns leg results into a verdict.
 *
 *   verdict.mjs plan  <results-dir>   legs to confirm (GITHUB_OUTPUT: confirm, any)
 *   verdict.mjs judge <results-dir>   table in the job summary; exit 1 unless OK
 *
 * LEGS holds the planned legs. A leg that passed leaves a file named
 * `<first|confirm>-<leg id>-<new|released>`; no file means it failed, so a
 * job that died before testing anything can never count as a pass.
 */
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Each failed leg is rerun on fresh runners with both SDKs. */
export function planConfirm(legs, passed) {
  return legs
    .filter((l) => !passed.has(`first-${l.id}-new`))
    .flatMap((l) => ["new", "released"].map((sdk) => ({ ...l, sdk })));
}

export function judge(legs, passed) {
  return legs.map(({ id }) => {
    if (passed.has(`first-${id}-new`)) return { id, verdict: "pass", ok: true };
    if (passed.has(`confirm-${id}-new`)) return { id, verdict: "flaky", ok: true };
    if (passed.has(`confirm-${id}-released`)) return { id, verdict: "regression", ok: false };
    return { id, verdict: "inconclusive", ok: false };
  });
}

const MEANING = {
  pass: "passed",
  flaky: "failed, then passed on a fresh runner",
  regression: "fails twice with the new SDK, passes with the released one",
  inconclusive: "fails with the released SDK too: environment, test or consumer problem",
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, dir] = process.argv.slice(2);
  const legs = JSON.parse(process.env.LEGS || "[]");
  if (!legs.length) throw new Error("LEGS is empty: nothing was planned, so nothing was tested");
  const passed = new Set(existsSync(dir) ? readdirSync(dir) : []);
  if (cmd === "plan") {
    const confirm = planConfirm(legs, passed);
    const text = `confirm=${JSON.stringify(confirm)}\nany=${confirm.length > 0}\n`;
    console.log(text);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
  } else if (cmd === "judge") {
    const rows = judge(legs, passed);
    const table = ["## Result", "", "| Suite | Verdict | |", "|---|---|---|", ...rows.map((r) => `| ${r.id} | ${r.ok ? "✅" : "❌"} ${r.verdict} | ${MEANING[r.verdict]} |`)].join("\n") + "\n";
    console.log(table);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
    process.exit(rows.every((r) => r.ok) ? 0 : 1);
  } else {
    throw new Error("usage: verdict.mjs plan|judge <results-dir>");
  }
}
