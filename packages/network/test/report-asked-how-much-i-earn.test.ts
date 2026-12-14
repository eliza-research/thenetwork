import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-how-much-i-earn", () => {
  test("report-asked-how-much-i-earn", () => {
    expect(reportKindOf("He asked how much I earn")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
