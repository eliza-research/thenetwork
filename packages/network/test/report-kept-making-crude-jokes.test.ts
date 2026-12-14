import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-making-crude-jokes", () => {
  test("report-kept-making-crude-jokes", () => {
    expect(reportKindOf("He kept making crude jokes")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
