import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-missions-california-no-comma", () => {
  test("corp-missions-california-no-comma", () => {
    expect(isCaliforniaCity("San Francisco CA")).toBe(true); expect(isCaliforniaCity("Los Angeles CA")).toBe(true);
    expect(isCaliforniaCity("San Francisco, CA")).toBe(true); expect(isCaliforniaCity("Austin TX")).toBe(false); expect(isCaliforniaCity("Canada")).toBe(false);
  });
});
