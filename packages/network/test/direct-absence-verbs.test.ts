import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";
describe("directFeedbackAbsence absence verbs", () => {
  test("stood-up/never-showed/no-showed forms read as absence", () => {
    for (const s of ["Alex stood me up", "Alex never showed", "Alex didn't show up", "Alex no-showed", "he never came"]) {
      expect(directFeedbackAbsence(s, ["Alex"]), s).toBe(true);
    }
    expect(directFeedbackAbsence("Alex showed up", ["Alex"])).toBe(false);
    expect(directFeedbackAbsence("Priya stood me up", ["Alex"])).toBe(false);
  });
});
