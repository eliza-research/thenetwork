import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-showed-up-at-my-home", () => {
  test("report-showed-up-at-my-home", () => {
    expect(reportKindOf("He showed up at my home")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
