import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const script = join(import.meta.dirname, "check-verdict.ts");

function runVerdict(lines: string[]): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [script], {
    input: `${lines.join("\n")}\n`,
    encoding: "utf8",
    env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
  });
  return { status: result.status, stdout: result.stdout };
}

const passing = JSON.stringify({
  ok: true,
  results: [{ ok: true, stage: "tests", summary: "all pass", detail: "" }],
});
const failing = JSON.stringify({
  ok: false,
  results: [{ ok: false, stage: "tests", summary: "one failure", detail: "" }],
});

describe("check-verdict gate", () => {
  test("a verdict line with leading spaces or a byte order mark still counts", () => {
    expect(runVerdict([`  ${passing}`]).status).toBe(0);
    expect(runVerdict([`\t${passing}`]).status).toBe(0);
    expect(runVerdict([`\uFEFF${passing}`]).status).toBe(0);
    expect(runVerdict([`  ${failing}`]).status).toBe(1);
  });

  test("a padded non-verdict line still does not replace a verdict", () => {
    expect(runVerdict([failing, '  {"ok":true,"results":[]}']).status).toBe(1);
    expect(runVerdict(["  not json"]).status).toBe(1);
  });
});
