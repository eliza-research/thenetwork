import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-about-my-salary", () => {
  test("report-asked-about-my-salary", () => {
    expect(reportKindOf("He asked about my salary")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
