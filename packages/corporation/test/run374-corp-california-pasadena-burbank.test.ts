import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-pasadena-burbank", () => {
  test("corp-california-pasadena-burbank", () => {
    expect(isCaliforniaCity("Pasadena")).toBe(true);
    expect(isCaliforniaCity("Burbank")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
