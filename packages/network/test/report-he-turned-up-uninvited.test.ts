import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-turned-up-uninvited", () => {
  test("report-he-turned-up-uninvited", () => {
    expect(reportKindOf("He turned up uninvited")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
