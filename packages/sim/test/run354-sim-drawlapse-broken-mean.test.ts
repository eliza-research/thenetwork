import { describe, expect, test } from "vitest";
import { drawLapse } from "../src/persona.ts";

describe("sim-drawlapse-broken-mean", () => {
  test("sim-drawlapse-broken-mean", () => {
    { const rng = { next: () => 0.5 } as never; expect(drawLapse(rng, 1000, -5)).toBeGreaterThanOrEqual(1000); expect(drawLapse(rng, 1000, NaN)).toBe(1000); }
    { const rng = { next: () => 0.5 } as never; expect(drawLapse(rng, 1000, 10)).toBeGreaterThan(1000); }
  });
});
