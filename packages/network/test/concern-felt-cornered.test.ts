import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-cornered", () => {
  test("concern-felt-cornered", () => {
    expect(checkInConcern("I felt cornered")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
