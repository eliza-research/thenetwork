import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report left me waiting", () => {
  test("report left me waiting", () => {
    expect(reportKindOf("He left me waiting for an hour")).toBe("no_show");
    expect(reportKindOf("He ghosted me")).toBe("no_show");
  });
});
