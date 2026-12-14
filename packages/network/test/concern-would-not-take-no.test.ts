import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-would-not-take-no", () => {
  test("concern-would-not-take-no", () => {
    expect(checkInConcern("He would not take no for an answer")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
