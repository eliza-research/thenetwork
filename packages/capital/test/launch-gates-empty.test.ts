import { expect, test } from "vitest";
import { launchGates, type Metrics } from "../experiments/run.ts";

function metric(): Metrics {
  return {
    v14Ratio: 0.9,
    v14Top: 1,
    v14Bottom: 0.9,
    partTop: 1,
    partBottom: 1,
    gaming: { adv_vouch_ring: { netGainShare: 0.1 } },
  } as unknown as Metrics;
}

test("launch gates with no measured seeds do not pass", () => {
  const empty = launchGates([], []);
  expect(empty.pass).toBe(false);
  expect(empty.primaryFairness.pass).toBe(false);
  expect(empty.primaryFairness.seeds).toBe(0);
  expect(empty.gaming.pass).toBe(false);
  expect(empty.healthTarget.met).toBe(false);
  expect(Number.isNaN(empty.healthTarget.ratio)).toBe(true);
  expect(Number.isNaN(empty.healthTarget.worstSeedRatio)).toBe(true);
});

test("launch gates with enough paired seeds still pass", () => {
  const on = Array.from({ length: 32 }, metric);
  const off = Array.from({ length: 32 }, metric);
  expect(launchGates(on, off).pass).toBe(true);
});
