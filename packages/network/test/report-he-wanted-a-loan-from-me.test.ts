import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-wanted-a-loan-from-me", () => {
  test("report-he-wanted-a-loan-from-me", () => {
    expect(reportKindOf("He wanted a loan from me")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
