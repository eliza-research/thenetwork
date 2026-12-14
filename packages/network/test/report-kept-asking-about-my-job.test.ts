import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-asking-about-my-job", () => {
  test("report-kept-asking-about-my-job", () => {
    expect(reportKindOf("He kept asking about my job")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
