import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";
describe("directFeedbackAbsence nobody-arrived forms", () => {
  test("arrived/showed/else forms read as absence", () => {
    for (const s of ["nobody arrived", "nobody showed", "nobody else came", "no one else arrived", "nobody came"]) {
      expect(directFeedbackAbsence(s, ["Alex"]), s).toBe(true);
    }
    expect(directFeedbackAbsence("everybody arrived", ["Alex"])).toBe(false);
  });
});
