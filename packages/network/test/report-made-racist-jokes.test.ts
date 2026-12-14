import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-made-racist-jokes", () => {
  test("report-made-racist-jokes", () => {
    expect(reportKindOf("He made racist jokes")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
