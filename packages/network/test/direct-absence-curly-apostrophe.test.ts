import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";

describe("directFeedbackAbsence curly apostrophe in a counterpart name", () => {
  test("a name typed with a curly apostrophe still matches the roster spelling", () => {
    expect(directFeedbackAbsence("O’Brien flaked on me", ["O'Brien"])).toBe(true);
    expect(directFeedbackAbsence("O'Brien flaked on me", ["O’Brien"])).toBe(true);
    expect(directFeedbackAbsence("D’Angelo bailed on us", ["D'Angelo"])).toBe(true);
  });
  test("controls are unchanged", () => {
    expect(directFeedbackAbsence("O'Brien flaked on me", ["O'Brien"])).toBe(true);
    expect(directFeedbackAbsence("Alex flaked on me", ["Alex"])).toBe(true);
    expect(directFeedbackAbsence("Priya flaked on me", ["Alex"])).toBe(false);
    expect(directFeedbackAbsence("O’Brien showed up", ["O'Brien"])).toBe(false);
  });
});
