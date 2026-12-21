import { describe, expect, test } from "vitest";
import { appHealth } from "../src/health.ts";

const HOUR = 3_600_000;
const state = (queuedAt: number) => ({
  clock: { now: 100 * HOUR },
  env: {},
  members: [],
  opportunities: [{ state: "IN_REVIEW", source: "engine", review: { queuedAt } }],
  stats: { alerts: [] },
}) as never;

describe("appHealth SLA", () => {
  test("an unreadable SLA marks nothing late and reports no SLA in force", () => {
    for (const bad of [NaN, Infinity, 0, -6]) {
      const h = appHealth("ntwrk" as never, state(0), bad);
      expect(h.slaMisses).toBe(0);
      expect(h.slaHours).toBe(0);
    }
  });
  test("a real SLA still counts a queued review past it", () => {
    expect(appHealth("ntwrk" as never, state(0), 6).slaMisses).toBe(1);
    expect(appHealth("ntwrk" as never, state(99 * HOUR), 6).slaMisses).toBe(0);
  });
});
