import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-repeated-spaces", () => {
  test("corp-california-repeated-spaces", () => {
    expect(isCaliforniaCity("San  Francisco")).toBe(true); expect(isCaliforniaCity("los   angeles")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false); expect(isCaliforniaCity("San Francisco")).toBe(true);
  });
});
