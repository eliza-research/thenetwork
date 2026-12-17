import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-napa-petaluma", () => {
  test("corp-california-napa-petaluma", () => {
    expect(isCaliforniaCity("Napa")).toBe(true);
    expect(isCaliforniaCity("Petaluma")).toBe(true);
    expect(isCaliforniaCity("Petaluma")).toBe(true);
    expect(isCaliforniaCity("Napa, AZ")).toBe(false);
    expect(isCaliforniaCity("Napa, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
