import { describe, expect, test } from "vitest";
import { SPEED_PRESETS, SPEEDS } from "../src/sources/game.ts";

describe("observatory speeds freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SPEEDS)).toBe(true);
    expect(Object.isFrozen(SPEED_PRESETS)).toBe(true);
    expect(() => (SPEED_PRESETS as Record<string, number>).turbo = 1).toThrow();
    expect(SPEED_PRESETS["1x"]).toBe(1_000);
  });
});
