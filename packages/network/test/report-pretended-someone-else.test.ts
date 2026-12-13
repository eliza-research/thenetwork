import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-pretended-someone-else", () => {
  test("report-pretended-someone-else", () => {
    expect(reportKindOf("He pretended to be someone else")).toBe("lying");
    expect(reportKindOf("He lied")).toBe("lying");
  });
});
