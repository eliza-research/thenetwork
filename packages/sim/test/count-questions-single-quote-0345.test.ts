import { describe, expect, test } from "vitest";
import { countQuestions } from "../src/judge/rules.ts";

describe("countQuestions", () => {
  test("a single-quoted question is quoted text, not a second question", () => {
    expect(countQuestions("'Really?' she asked. And you?")).toBe(1);
    expect(countQuestions("\u2018Really?\u2019 she asked. And you?")).toBe(1);
  });

  test("apostrophes do not open a quote", () => {
    expect(countQuestions("don't you think? really?")).toBe(2);
  });

  test("double-quoted questions still do not count", () => {
    expect(countQuestions('"Really?" she asked. And you?')).toBe(1);
  });
});
