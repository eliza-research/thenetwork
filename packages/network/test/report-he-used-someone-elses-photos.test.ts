import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-he-used-someone-elses-photos", () => {
  test("report-he-used-someone-elses-photos", () => {
    expect(reportKindOf("He used someone elses photos")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
