import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-his-profile-was-misleading", () => {
  test("report-his-profile-was-misleading", () => {
    expect(reportKindOf("His profile was misleading")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
