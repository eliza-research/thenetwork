import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-i-felt-alarmed", () => {
  test("concern-i-felt-alarmed", () => {
    expect(checkInConcern("I felt alarmed")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
