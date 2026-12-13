import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report didnt bother showing up", () => {
  test("report didnt bother showing up", () => {
    expect(reportKindOf("He didn't bother showing up")).toBe("no_show");
    expect(reportKindOf("He ghosted me")).toBe("no_show");
  });
});
