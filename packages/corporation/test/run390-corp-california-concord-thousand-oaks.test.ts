import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-concord-thousand-oaks", () => {
  test("corp-california-concord-thousand-oaks", () => {
    expect(isCaliforniaCity("Concord")).toBe(true);
    expect(isCaliforniaCity("Thousand Oaks")).toBe(true);
    expect(isCaliforniaCity("Thousand-Oaks")).toBe(true);
    expect(isCaliforniaCity("Concord, AZ")).toBe(false);
    expect(isCaliforniaCity("Concord, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
