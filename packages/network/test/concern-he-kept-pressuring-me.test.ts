import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-he-kept-pressuring-me", () => {
  test("concern-he-kept-pressuring-me", () => {
    expect(checkInConcern("He kept pressuring me")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
