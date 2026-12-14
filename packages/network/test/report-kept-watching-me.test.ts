import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-kept-watching-me", () => {
  test("report-kept-watching-me", () => {
    expect(reportKindOf("He kept watching me")).toBe("unsafe");
    expect(reportKindOf("He followed me")).toBe("unsafe");
  });
});
