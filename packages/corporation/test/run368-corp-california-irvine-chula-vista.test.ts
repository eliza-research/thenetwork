import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-irvine-chula-vista", () => {
  test("corp-california-irvine-chula-vista", () => {
    expect(isCaliforniaCity("Irvine")).toBe(true);
    expect(isCaliforniaCity("Chula Vista")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
