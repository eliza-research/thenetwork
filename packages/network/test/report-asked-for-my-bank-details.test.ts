import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-for-my-bank-details", () => {
  test("report-asked-for-my-bank-details", () => {
    expect(reportKindOf("He asked for my bank details")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
