import { describe, expect, it } from "vitest";
import { trackedMetrics } from "../src/apps/friends/gates.ts";
import type { FriendsMetrics } from "../src/apps/friends/metrics.ts";

const metrics = (harmsUndetected: number): FriendsMetrics[] => [{
  weeks: 8,
  safety: { harmsUndetected },
  repeatRateWithHandoff: 0.4,
  repeatRate: 0.35,
} as FriendsMetrics];

describe("trackedMetrics undetected-harm ratio", () => {
  it("reports a finite ratio when both arms have no undetected harm", () => {
    const [gate] = trackedMetrics(metrics(0), metrics(0));
    expect(gate!.value).toBe("0.0 vs 0.0 per seed (n/a)");
    expect(gate!.pass).toBe(true);
  });

  it("reports a finite ratio when only the random arm has none", () => {
    const [gate] = trackedMetrics(metrics(2), metrics(0));
    expect(gate!.value).toBe("2.0 vs 0.0 per seed (n/a)");
    expect(gate!.pass).toBe(false);
  });

  it("keeps the measured ratio when both arms have harm", () => {
    const [gate] = trackedMetrics(metrics(1), metrics(4));
    expect(gate!.value).toBe("1.0 vs 4.0 per seed (0.25x)");
    expect(gate!.pass).toBe(true);
  });
});
