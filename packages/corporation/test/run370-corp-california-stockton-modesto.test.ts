import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-stockton-modesto", () => {
  test("corp-california-stockton-modesto", () => {
    expect(isCaliforniaCity("Stockton")).toBe(true);
    expect(isCaliforniaCity("Modesto")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
