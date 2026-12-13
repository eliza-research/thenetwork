import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-wanted-me-to-send-money", () => {
  test("report-wanted-me-to-send-money", () => {
    expect(reportKindOf("He wanted me to send money")).toBe("scam");
    expect(reportKindOf("He asked me for money")).toBe("scam");
  });
});
