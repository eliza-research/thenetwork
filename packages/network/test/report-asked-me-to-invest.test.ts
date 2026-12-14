import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-me-to-invest", () => {
  test("report-asked-me-to-invest", () => {
    expect(reportKindOf("He asked me to invest")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
