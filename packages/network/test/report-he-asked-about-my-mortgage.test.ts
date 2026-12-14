import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-asked-about-my-mortgage", () => {
  test("report-he-asked-about-my-mortgage", () => {
    expect(reportKindOf("He asked about my mortgage")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
