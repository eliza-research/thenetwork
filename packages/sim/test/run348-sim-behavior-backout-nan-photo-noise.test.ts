import { describe, expect, test } from "vitest";
import { SlopBehavior } from "../src/apps/slop/behavior.ts";

describe("sim-behavior-backout-nan-photo-noise", () => {
  test("sim-behavior-backout-nan-photo-noise", () => {
    { const oracle = { p: () => ({}), backoutProb: () => 1 } as never; let backs = 0; for (let i = 0; i < 20; i++) if (new SlopBehavior(oracle, i).backsOut("a" as never, "b" as never, `c${i}`, true, Number.NaN)) backs++; expect(backs).toBe(20); }
    { const oracle = { p: () => ({}), backoutProb: () => 1 } as never; let backs = 0; for (let i = 0; i < 20; i++) if (new SlopBehavior(oracle, i).backsOut("a" as never, "b" as never, `c${i}`, true, 0)) backs++; expect(backs).toBe(0); }
  });
});
