import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-trapped", () => {
  test("concern-felt-trapped", () => {
    expect(checkInConcern("I felt trapped")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
