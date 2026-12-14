import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-hid-her-marital-status", () => {
  test("report-she-hid-her-marital-status", () => {
    expect(reportKindOf("She hid her marital status")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
