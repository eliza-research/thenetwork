import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-pretended-to-be-single", () => {
  test("report-pretended-to-be-single", () => {
    expect(reportKindOf("He pretended to be single")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
