import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-wanted-my-banking-login", () => {
  test("report-wanted-my-banking-login", () => {
    expect(reportKindOf("He wanted my banking login")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
