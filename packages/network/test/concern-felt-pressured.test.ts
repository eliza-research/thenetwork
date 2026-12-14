import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-pressured", () => {
  test("concern-felt-pressured", () => {
    expect(checkInConcern("I felt pressured")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
