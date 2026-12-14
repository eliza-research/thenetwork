import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-asking-about-my-income", () => {
  test("report-kept-asking-about-my-income", () => {
    expect(reportKindOf("He kept asking about my income")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
