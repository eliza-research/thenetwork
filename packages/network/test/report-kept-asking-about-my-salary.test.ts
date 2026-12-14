import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-asking-about-my-salary", () => {
  test("report-kept-asking-about-my-salary", () => {
    expect(reportKindOf("He kept asking about my salary")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
