import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-palm-springs-indio", () => {
  test("corp-california-palm-springs-indio", () => {
    expect(isCaliforniaCity("Palm Springs")).toBe(true);
    expect(isCaliforniaCity("Indio")).toBe(true);
    expect(isCaliforniaCity("Palm-Springs")).toBe(true);
    expect(isCaliforniaCity("Palm Springs, AZ")).toBe(false);
    expect(isCaliforniaCity("Palm Springs, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
