import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-hesperia-apple-valley", () => {
  test("corp-california-hesperia-apple-valley", () => {
    expect(isCaliforniaCity("Hesperia")).toBe(true);
    expect(isCaliforniaCity("Apple Valley")).toBe(true);
    expect(isCaliforniaCity("Apple-Valley")).toBe(true);
    expect(isCaliforniaCity("Hesperia, AZ")).toBe(false);
    expect(isCaliforniaCity("Hesperia, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
