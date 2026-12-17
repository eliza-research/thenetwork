import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-carlsbad-temecula", () => {
  test("corp-california-carlsbad-temecula", () => {
    expect(isCaliforniaCity("Carlsbad")).toBe(true);
    expect(isCaliforniaCity("Temecula")).toBe(true);
    expect(isCaliforniaCity("Temecula")).toBe(true);
    expect(isCaliforniaCity("Carlsbad, AZ")).toBe(false);
    expect(isCaliforniaCity("Carlsbad, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
