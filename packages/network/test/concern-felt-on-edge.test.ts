import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-on-edge", () => {
  test("concern-felt-on-edge", () => {
    expect(checkInConcern("I felt on edge")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
