import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-mocked-my-accent", () => {
  test("report-mocked-my-accent", () => {
    expect(reportKindOf("He mocked my accent")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
