import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-kept-asking-about-my-savings", () => {
  test("report-he-kept-asking-about-my-savings", () => {
    expect(reportKindOf("He kept asking about my savings")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
