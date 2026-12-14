import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-his-photos-were-heavily-filtered", () => {
  test("report-his-photos-were-heavily-filtered", () => {
    expect(reportKindOf("His photos were heavily filtered")).toBe("lying");
    expect(reportKindOf("He used old photos")).toBe("lying");
  });
});
