import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-creeped-out", () => {
  test("concern-felt-creeped-out", () => {
    expect(checkInConcern("I felt creeped out")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
