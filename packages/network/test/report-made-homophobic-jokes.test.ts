import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-made-homophobic-jokes", () => {
  test("report-made-homophobic-jokes", () => {
    expect(reportKindOf("He made homophobic jokes")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
