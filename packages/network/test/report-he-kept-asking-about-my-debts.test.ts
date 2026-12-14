import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-kept-asking-about-my-debts", () => {
  test("report-he-kept-asking-about-my-debts", () => {
    expect(reportKindOf("He kept asking about my debts")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
