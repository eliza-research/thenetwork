import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-he-would-not-leave-me-alone", () => {
  test("concern-he-would-not-leave-me-alone", () => {
    expect(checkInConcern("He would not leave me alone")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
