import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-bay-area", () => {
  test("corp-california-bay-area", () => {
    expect(isCaliforniaCity("SF Bay Area")).toBe(true);
    expect(isCaliforniaCity("Bay Area")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
