import { describe, expect, test } from "vitest";
import { checkMessage, countQuestions } from "../src/judge/rules.ts";

describe("sim-rules-fullwidth-question", () => {
  test("sim-rules-fullwidth-question", () => {
    expect(countQuestions("Ready\uFF1F Sure\uFF1F")).toBe(2);
    expect(checkMessage("Ready\uFF1F Sure\uFF1F").violations.map((v) => v.rule)).toContain("one_question");
    expect(countQuestions("Ready?")).toBe(1);
  });
});
