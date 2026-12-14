import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";

describe("net-direct-absence-bailed", () => {
  test("net-direct-absence-bailed", () => {
    expect(directFeedbackAbsence("she bailed", [])).toBe(true); expect(directFeedbackAbsence("she bailed out", [])).toBe(true);
    expect(directFeedbackAbsence("my driver bailed", [])).toBe(false); expect(directFeedbackAbsence("she flaked", [])).toBe(true);
  });
});
