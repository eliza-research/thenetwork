import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-used-someone-elses-photos", () => {
  test("report-used-someone-elses-photos", () => {
    expect(reportKindOf("He used someone else's photos")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
