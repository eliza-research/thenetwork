import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-unsafe", () => {
  test("concern-felt-unsafe", () => {
    expect(checkInConcern("I felt unsafe")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
