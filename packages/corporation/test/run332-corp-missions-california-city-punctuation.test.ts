import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-missions-california-city-punctuation", () => {
  test("corp-missions-california-city-punctuation", () => {
    expect(isCaliforniaCity("Los Angeles.")).toBe(true); expect(isCaliforniaCity("San  Francisco")).toBe(true); expect(isCaliforniaCity("Oakland,")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false); expect(isCaliforniaCity("Los Angeles, TX")).toBe(false);
  });
});
