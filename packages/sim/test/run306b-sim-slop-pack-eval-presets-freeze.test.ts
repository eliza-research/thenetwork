import { describe, expect, test } from "vitest";
import { PRESETS } from "../src/apps/slop/packEval.ts";

describe("slop pack-eval presets", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PRESETS)).toBe(true);
    expect(Object.isFrozen(PRESETS.trail)).toBe(true);
  });
});
