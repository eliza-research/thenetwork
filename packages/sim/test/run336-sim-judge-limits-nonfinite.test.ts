import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-judge-limits-nonfinite", () => {
  test("sim-judge-limits-nonfinite", () => {
    expect(checkMessage("x".repeat(500), { maxChars: Number.NaN }).violations.map(v => v.rule)).toContain("length"); expect(checkMessage("ready? sure?", { maxQuestions: Number.NaN }).violations.map(v => v.rule)).toContain("one_question");
    expect(checkMessage("hello there").pass).toBe(true); expect(checkMessage("ready?", { maxQuestions: 1 }).pass).toBe(true);
  });
});
