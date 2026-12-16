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
  next: "all green",
  wrote: {},
});
const failing = JSON.stringify({
  ok: false,
  results: [{ ok: false, stage: "tests", summary: "one failure", detail: "" }],
  next: "fix the failure",
  wrote: {},
});

describe("check-verdict gate", () => {
  test("a well-formed passing verdict passes and a failing one fails", () => {
    expect(runVerdict([passing]).status).toBe(0);
    expect(runVerdict([failing]).status).toBe(1);
  });

  test("an empty results list is not a verdict", () => {
    const { status, stdout } = runVerdict(['{"ok":true,"results":[]}']);
    expect(status).toBe(1);
    expect(stdout).toContain("without a verdict");
  });

  test("a malformed stage row is not a verdict", () => {
    expect(runVerdict(['{"ok":true,"results":[{"ok":true}]}']).status).toBe(1);
  });

  test("an ok flag that disagrees with its stages is not a verdict", () => {
    const lying = JSON.stringify({
      ok: false,
      results: [{ ok: true, stage: "tests", summary: "all pass", detail: "" }],
      next: "all green",
      wrote: {},
    });
    expect(runVerdict([lying]).status).toBe(1);
  });

  test("a stray empty results line cannot erase a failing verdict", () => {
    expect(runVerdict([failing, '{"ok":true,"results":[]}']).status).toBe(1);
  });

  test("a verdict line without the check's next and wrote fields is not a verdict", () => {
    const bare = JSON.stringify({
      ok: true,
      results: [{ ok: true, stage: "tests", summary: "all pass", detail: "" }],
    });
    const { status, stdout } = runVerdict([bare]);
    expect(status).toBe(1);
    expect(stdout).toContain("without a verdict");
  });

  test("a second well-formed verdict cannot replace the first", () => {
    const { status, stdout } = runVerdict([failing, passing]);
    expect(status).toBe(1);
    expect(stdout).toContain("more than one verdict");
    expect(runVerdict([passing, passing]).status).toBe(1);
  });
});
