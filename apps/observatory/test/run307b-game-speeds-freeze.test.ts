import { describe, expect, test } from "vitest";
import { SPEED_PRESETS, SPEEDS } from "../src/sources/game.ts";

describe("game speeds/presets", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SPEEDS)).toBe(true);
    expect(Object.isFrozen(SPEED_PRESETS)).toBe(true);
  });
});
