import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-wanted-my-sort-code", () => {
  test("report-he-wanted-my-sort-code", () => {
    expect(reportKindOf("He wanted my sort code")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
