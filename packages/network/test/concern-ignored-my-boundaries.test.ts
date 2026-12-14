import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-ignored-my-boundaries", () => {
  test("concern-ignored-my-boundaries", () => {
    expect(checkInConcern("He ignored my boundaries")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
