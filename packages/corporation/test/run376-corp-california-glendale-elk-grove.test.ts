import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-glendale-elk-grove", () => {
  test("corp-california-glendale-elk-grove", () => {
    expect(isCaliforniaCity("Glendale")).toBe(true);
    expect(isCaliforniaCity("Elk Grove")).toBe(true);
    expect(isCaliforniaCity("Elk-Grove")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
