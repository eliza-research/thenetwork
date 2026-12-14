import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-turned-up-at-my-work", () => {
  test("report-he-turned-up-at-my-work", () => {
    expect(reportKindOf("He turned up at my work")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
