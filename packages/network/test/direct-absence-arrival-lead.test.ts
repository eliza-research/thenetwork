import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";

describe("directFeedbackAbsence arrival lead", () => {
  test("turned up and arrived read like came", () => {
    expect(directFeedbackAbsence("I came, but nobody came", [])).toBe(true);
    expect(directFeedbackAbsence("I turned up, but nobody came", [])).toBe(true);
    expect(directFeedbackAbsence("I arrived but nobody came", [])).toBe(true);
    expect(directFeedbackAbsence("I arrived, but he flaked", [])).toBe(true);
  });

  test("arriving on its own is not an absence", () => {
    expect(directFeedbackAbsence("I arrived early", [])).toBe(false);
    expect(directFeedbackAbsence("I turned up late", [])).toBe(false);
  });
});
