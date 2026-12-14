import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-jokes-about-my-body", () => {
  test("report-jokes-about-my-body", () => {
    expect(reportKindOf("He made jokes about my body")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
