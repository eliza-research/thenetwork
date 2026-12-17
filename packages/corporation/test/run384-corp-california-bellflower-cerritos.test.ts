import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-bellflower-cerritos", () => {
  test("corp-california-bellflower-cerritos", () => {
    expect(isCaliforniaCity("Bellflower")).toBe(true);
    expect(isCaliforniaCity("Cerritos")).toBe(true);
    expect(isCaliforniaCity("Cerritos")).toBe(true);
    expect(isCaliforniaCity("Bellflower, AZ")).toBe(false);
    expect(isCaliforniaCity("Bellflower, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
