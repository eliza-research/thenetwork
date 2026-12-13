import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-gut-said-no", () => {
  test("concern-gut-said-no", () => {
    expect(checkInConcern("My gut said no")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
