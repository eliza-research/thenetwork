import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-wanted-my-account-number", () => {
  test("report-he-wanted-my-account-number", () => {
    expect(reportKindOf("He wanted my account number")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
