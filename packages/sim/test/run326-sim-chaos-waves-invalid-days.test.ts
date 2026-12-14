import { describe, expect, test } from "vitest";
import { buildDefaultChaosWaves } from "../src/fullAppActors.ts";

describe("sim-chaos-waves-invalid-days", () => {
  test("sim-chaos-waves-invalid-days", () => {
    expect(buildDefaultChaosWaves(Number.NaN)).toEqual(buildDefaultChaosWaves(21));
    expect(buildDefaultChaosWaves(0)).toEqual(buildDefaultChaosWaves(21));
    expect(Math.max(...buildDefaultChaosWaves(7).map(w => w.startDay))).toBeLessThanOrEqual(6);
  });
});
