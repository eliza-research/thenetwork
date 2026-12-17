import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-el-monte-downey", () => {
  test("corp-california-el-monte-downey", () => {
    expect(isCaliforniaCity("El Monte")).toBe(true);
    expect(isCaliforniaCity("Downey")).toBe(true);
    expect(isCaliforniaCity("El-Monte")).toBe(true);
    expect(isCaliforniaCity("El Monte, AZ")).toBe(false);
    expect(isCaliforniaCity("El Monte, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
