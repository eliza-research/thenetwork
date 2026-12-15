import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-fresno", () => {
  test("corp-california-fresno", () => {
    expect(isCaliforniaCity("Fresno")).toBe(true);
    expect(isCaliforniaCity("Silicon Valley")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
