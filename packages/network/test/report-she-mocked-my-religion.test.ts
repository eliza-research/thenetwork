import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-mocked-my-religion", () => {
  test("report-she-mocked-my-religion", () => {
    expect(reportKindOf("She mocked my religion")).toBe("harassment");
    expect(reportKindOf("He made sexual comments")).toBe("harassment");
  });
});
