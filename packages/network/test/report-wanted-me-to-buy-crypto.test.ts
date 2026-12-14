import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-wanted-me-to-buy-crypto", () => {
  test("report-wanted-me-to-buy-crypto", () => {
    expect(reportKindOf("He wanted me to buy crypto")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
