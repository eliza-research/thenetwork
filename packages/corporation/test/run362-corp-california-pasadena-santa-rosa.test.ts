import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-pasadena-santa-rosa", () => {
  test("corp-california-pasadena-santa-rosa", () => {
    expect(isCaliforniaCity("Pasadena")).toBe(true);
    expect(isCaliforniaCity("Santa Rosa")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
