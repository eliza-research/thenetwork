import { describe, expect, test } from "vitest";
import { EFFORT_TABLE, effortOverlay } from "../src/levers.ts";

describe("capital-effort-table-frozen", () => {
  test("capital-effort-table-frozen", () => {
    expect(Object.isFrozen(EFFORT_TABLE)).toBe(true);
    expect(Object.isFrozen(EFFORT_TABLE[3].network)).toBe(true);
    expect(effortOverlay([], 0).tier).toBe(0);
  });
});
