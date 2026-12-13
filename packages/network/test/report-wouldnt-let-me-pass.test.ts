import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-wouldnt-let-me-pass", () => {
  test("report-wouldnt-let-me-pass", () => {
    expect(reportKindOf("He wouldn't let me pass")).toBe("unsafe");
    expect(reportKindOf("He wouldn't let me leave")).toBe("unsafe");
  });
});
