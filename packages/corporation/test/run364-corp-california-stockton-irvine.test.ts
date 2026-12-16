import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-stockton-irvine", () => {
  test("corp-california-stockton-irvine", () => {
    expect(isCaliforniaCity("Stockton")).toBe(true);
    expect(isCaliforniaCity("Irvine")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
    expect(isCaliforniaCity("Fremont")).toBe(false);
    expect(isCaliforniaCity("Glendale")).toBe(false);
  });
});
