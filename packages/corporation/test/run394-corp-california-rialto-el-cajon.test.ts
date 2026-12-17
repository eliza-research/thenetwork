import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-rialto-el-cajon", () => {
  test("corp-california-rialto-el-cajon", () => {
    expect(isCaliforniaCity("Rialto")).toBe(true);
    expect(isCaliforniaCity("El Cajon")).toBe(true);
    expect(isCaliforniaCity("El-Cajon")).toBe(true);
    expect(isCaliforniaCity("Rialto, AZ")).toBe(false);
    expect(isCaliforniaCity("Rialto, CA")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
