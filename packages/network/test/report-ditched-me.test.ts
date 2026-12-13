import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-ditched-me", () => {
  test("report-ditched-me", () => {
    expect(reportKindOf("She ditched me")).toBe("no_show");
    expect(reportKindOf("She stood me up")).toBe("no_show");
  });
});
