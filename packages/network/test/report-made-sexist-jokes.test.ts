import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-made-sexist-jokes", () => {
  test("report-made-sexist-jokes", () => {
    expect(reportKindOf("He made sexist jokes")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
