import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-instincts-said-no", () => {
  test("concern-instincts-said-no", () => {
    expect(checkInConcern("My instincts said no")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
