import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-pretended-to-be-divorced", () => {
  test("report-he-pretended-to-be-divorced", () => {
    expect(reportKindOf("He pretended to be divorced")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
