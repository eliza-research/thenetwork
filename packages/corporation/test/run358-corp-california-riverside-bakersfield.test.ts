import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-riverside-bakersfield", () => {
  test("corp-california-riverside-bakersfield", () => {
    expect(isCaliforniaCity("Riverside")).toBe(true);
    expect(isCaliforniaCity("Bakersfield")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
