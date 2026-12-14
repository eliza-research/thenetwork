import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-kept-asking-about-my-rent", () => {
  test("report-he-kept-asking-about-my-rent", () => {
    expect(reportKindOf("He kept asking about my rent")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
