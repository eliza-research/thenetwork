import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-costa-mesa-murrieta", () => {
  test("corp-california-costa-mesa-murrieta", () => {
    expect(isCaliforniaCity("Costa Mesa")).toBe(true);
    expect(isCaliforniaCity("Murrieta")).toBe(true);
    expect(isCaliforniaCity("Costa-Mesa")).toBe(true);
    expect(isCaliforniaCity("Costa Mesa, AZ")).toBe(false);
    expect(isCaliforniaCity("Costa Mesa, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
