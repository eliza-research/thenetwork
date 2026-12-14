import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-disrespected", () => {
  test("concern-felt-disrespected", () => {
    expect(checkInConcern("I felt disrespected")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
