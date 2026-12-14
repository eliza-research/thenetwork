import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-touched-my-leg", () => {
  test("report-touched-my-leg", () => {
    expect(reportKindOf("He touched my leg")).toBe("unsafe");
    expect(reportKindOf("He touched me")).toBe("unsafe");
  });
});
