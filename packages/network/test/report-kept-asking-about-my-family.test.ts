import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-asking-about-my-family", () => {
  test("report-kept-asking-about-my-family", () => {
    expect(reportKindOf("He kept asking about my family")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
