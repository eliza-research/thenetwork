import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-showed-up-uninvited", () => {
  test("report-showed-up-uninvited", () => {
    expect(reportKindOf("He showed up uninvited")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
