import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("concern-felt-like-a-setup", () => {
  test("concern-felt-like-a-setup", () => {
    expect(checkInConcern("It felt like a setup")).toBe(true);
    expect(checkInConcern("It felt off")).toBe(true);
  });
});
