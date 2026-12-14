import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-kept-making-lewd-jokes", () => {
  test("report-he-kept-making-lewd-jokes", () => {
    expect(reportKindOf("He kept making lewd jokes")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
