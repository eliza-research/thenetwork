import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-intimidated", () => {
  test("concern-felt-intimidated", () => {
    expect(checkInConcern("I felt intimidated")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
