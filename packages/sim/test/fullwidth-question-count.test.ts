import { describe, expect, test } from "vitest";
import { checkMessage, countQuestions } from "../src/judge/rules.ts";

describe("question counting", () => {
  test("fullwidth question marks count as questions", () => {
    expect(countQuestions("Ready？ Really？")).toBe(2);
    expect(checkMessage("Ready？ Really？").violations.map((v) => v.rule)).toContain("one_question");
  });

  test("repeated and quoted fullwidth marks follow the ASCII rules", () => {
    expect(countQuestions("Ready？？")).toBe(1);
    expect(countQuestions("She asked “ready？” twice？")).toBe(1);
    expect(countQuestions("Ready? Really?")).toBe(2);
  });
});
