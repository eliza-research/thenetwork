import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-fremont-irvine", () => {
  test("corp-california-fremont-irvine", () => {
    expect(isCaliforniaCity("Fremont")).toBe(true);
    expect(isCaliforniaCity("Irvine")).toBe(true);
    expect(isCaliforniaCity("Irvine")).toBe(true);
    expect(isCaliforniaCity("Fremont, AZ")).toBe(false);
    expect(isCaliforniaCity("Fremont, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
