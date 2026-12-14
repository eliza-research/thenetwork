import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-asked-about-my-bank-account", () => {
  test("report-asked-about-my-bank-account", () => {
    expect(reportKindOf("He asked about my bank account")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
