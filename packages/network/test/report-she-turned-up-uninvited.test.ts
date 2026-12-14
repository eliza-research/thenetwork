import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-turned-up-uninvited", () => {
  test("report-she-turned-up-uninvited", () => {
    expect(reportKindOf("She turned up uninvited")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
