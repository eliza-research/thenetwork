import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";
describe("directFeedbackAbsence counterpart subjects", () => {
  test("role subjects read as the counterpart", () => {
    for (const s of ["the guy flaked on me", "the woman i was supposed to meet bailed on me", "the person flaked", "he flaked on me"]) {
      expect(directFeedbackAbsence(s, ["Alex"]), s).toBe(true);
    }
    expect(directFeedbackAbsence("my brother flaked on me", ["Alex"])).toBe(false);
  });
});
