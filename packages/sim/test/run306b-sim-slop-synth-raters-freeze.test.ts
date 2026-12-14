import { describe, expect, test } from "vitest";
import { SYNTH_RATERS } from "../src/apps/slop/clefSynth.ts";

describe("slop synth raters", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SYNTH_RATERS)).toBe(true);
    expect(Object.isFrozen(SYNTH_RATERS[0])).toBe(true);
  });
});
