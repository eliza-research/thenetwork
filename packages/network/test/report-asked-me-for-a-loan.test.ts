import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-me-for-a-loan", () => {
  test("report-asked-me-for-a-loan", () => {
    expect(reportKindOf("He asked me for a loan")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
