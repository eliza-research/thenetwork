import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-watched", () => {
  test("concern-felt-watched", () => {
    expect(checkInConcern("I felt watched")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
