import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-huntington-santa-clarita", () => {
  test("corp-california-huntington-santa-clarita", () => {
    expect(isCaliforniaCity("Huntington Beach")).toBe(true);
    expect(isCaliforniaCity("Santa Clarita")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
