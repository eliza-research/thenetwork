import { describe, expect, test } from "vitest";
import { checkMessage } from "../src/judge/rules.ts";

describe("sim-rules-invalid-limits", () => {
  test("sim-rules-invalid-limits", () => {
    expect(checkMessage("x".repeat(481), { maxChars: Number.NaN }).violations.some(v => v.rule === "length" && v.severity === "error")).toBe(true); expect(checkMessage("One? Two?", { maxQuestions: Number.NaN }).violations.some(v => v.rule === "one_question")).toBe(true);
    expect(checkMessage("hello", { maxChars: Number.NaN }).pass).toBe(true); expect(checkMessage("x".repeat(100), { maxChars: 50 }).violations.some(v => v.rule === "length")).toBe(true);
  });
});
