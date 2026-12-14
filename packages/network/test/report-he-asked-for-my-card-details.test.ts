import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-asked-for-my-card-details", () => {
  test("report-he-asked-for-my-card-details", () => {
    expect(reportKindOf("He asked for my card details")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
