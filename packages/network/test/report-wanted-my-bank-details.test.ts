import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-wanted-my-bank-details", () => {
  test("report-wanted-my-bank-details", () => {
    expect(reportKindOf("He wanted my bank details")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
