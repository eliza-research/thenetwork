import { describe, expect, test } from "vitest";
import { LONG_RATE_WINDOWS } from "../src/store.ts";

describe("platform long rate windows freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LONG_RATE_WINDOWS)).toBe(true);
    expect(() => (LONG_RATE_WINDOWS as Record<string, number>).stop_hint = 0).toThrow();
    expect(LONG_RATE_WINDOWS.stop_hint).toBeGreaterThan(0);
  });
});
