import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("net-report-scam-bank-details", () => {
  test("net-report-scam-bank-details", () => {
    expect(reportKindOf("he asked for my bank details")).toBe("scam");
    expect(reportKindOf("she asked for the verification code")).toBe("scam");
    expect(reportKindOf("he asked about my job")).toBe("other");
  });
});
