import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-asked-for-my-pin-number", () => {
  test("report-he-asked-for-my-pin-number", () => {
    expect(reportKindOf("He asked for my pin number")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
