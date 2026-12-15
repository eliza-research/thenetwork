import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";

describe("net-absence-exclaim-run", () => {
  test("net-absence-exclaim-run", () => {
    expect(directFeedbackAbsence("she flaked!!", [])).toBe(true);
    expect(directFeedbackAbsence("she flaked!.", [])).toBe(true);
    expect(directFeedbackAbsence("she flaked", [])).toBe(true);
    expect(directFeedbackAbsence("my driver flaked!!", [])).toBe(false);
    expect(directFeedbackAbsence("she flaked?!", [])).toBe(true);
    expect(directFeedbackAbsence("she flaked!?", [])).toBe(true);
    expect(directFeedbackAbsence("nobody came?!", [])).toBe(true);
    expect(directFeedbackAbsence("she flaked?", [])).toBe(false);
  });
});
