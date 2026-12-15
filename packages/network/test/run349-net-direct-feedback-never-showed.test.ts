import { describe, expect, test } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";

describe("net-direct-feedback-never-showed", () => {
  test("net-direct-feedback-never-showed", () => {
    expect(directFeedbackAbsence("Sarah never showed", ["Sarah"])).toBe(true);
    expect(directFeedbackAbsence("he never arrived", ["Sarah"])).toBe(true);
    expect(directFeedbackAbsence("Tom never showed", ["Sarah"])).toBe(false);
  });
});
