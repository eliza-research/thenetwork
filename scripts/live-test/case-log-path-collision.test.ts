import { describe, expect, test } from "vitest";
import { caseLogPath } from "./state.ts";

describe("caseLogPath punctuation collisions", () => {
  test("ids that differ only by an unsafe character get different log paths", () => {
    expect(caseLogPath("/logs", "a/b")).not.toBe(caseLogPath("/logs", "a_b"));
    expect(caseLogPath("/logs", "a~2fb")).not.toBe(caseLogPath("/logs", "a/b"));
    expect(caseLogPath("/logs", "case-1", "run/2")).not.toBe(caseLogPath("/logs", "case-1", "run_2"));
    expect(caseLogPath("/logs", "a.b")).not.toBe(caseLogPath("/logs", "a", "b"));
  });

  test("plain ids keep their existing path", () => {
    expect(caseLogPath("/logs", "case-1_2-x")).toBe("/logs/case-1_2-x.json");
    expect(caseLogPath("/logs", "case-1", "run-2")).toBe("/logs/case-1.run-2.json");
  });
});
