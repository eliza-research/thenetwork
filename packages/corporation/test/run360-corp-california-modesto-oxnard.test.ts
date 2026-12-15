import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-modesto-oxnard", () => {
  test("corp-california-modesto-oxnard", () => {
    expect(isCaliforniaCity("Modesto")).toBe(true);
    expect(isCaliforniaCity("Oxnard")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
