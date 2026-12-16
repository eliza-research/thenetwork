import { describe, expect, test } from "vitest";
import { isCaliforniaCity } from "../src/missions.ts";

describe("corp-california-salinas-sunnyvale", () => {
  test("corp-california-salinas-sunnyvale", () => {
    expect(isCaliforniaCity("Salinas")).toBe(true);
    expect(isCaliforniaCity("Sunnyvale")).toBe(true);
    expect(isCaliforniaCity("Austin")).toBe(false);
  });
});
