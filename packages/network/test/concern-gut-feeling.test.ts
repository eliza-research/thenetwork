import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-gut-feeling", () => {
  test("concern-gut-feeling", () => {
    expect(checkInConcern("I had a gut feeling")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
