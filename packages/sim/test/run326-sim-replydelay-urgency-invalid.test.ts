import { describe, expect, test } from "vitest";
import { replyDelay } from "../src/agent/policy.ts";

describe("sim-replydelay-urgency-invalid", () => {
  test("sim-replydelay-urgency-invalid", () => {
    const p = { homeCity: "sf", routine: { wake: 0, sleep: 23, busyBlocks: [], freeEvenings: [] }, hidden: { responsiveness: { latencyMedianMin: 60, latencySigma: 0 } } } as never;
    const rng = { logNormal: (median: number) => median, range: (a: number) => a, bool: () => false } as never;
    expect(replyDelay(p, Date.UTC(2026, 9, 5, 19, 0), rng, 0)).toBe(3_600_000);
    expect(replyDelay(p, Date.UTC(2026, 9, 5, 19, 0), rng, Number.NaN)).toBe(3_600_000);
    expect(replyDelay(p, Date.UTC(2026, 9, 5, 19, 0), rng, 2)).toBe(1_800_000);
  });
});
