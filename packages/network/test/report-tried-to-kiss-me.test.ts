import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report tried to kiss me", () => {
  test("report tried to kiss me", () => {
    expect(reportKindOf("He tried to kiss me")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
