import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState, computeTimeSeries } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same member listed twice is one signup in the analytics engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const member = (id: string) => ({
    id, city: "nyc", joined: true, joinedAt: at - 40 * 86_400_000, minor: false, state: "active",
    counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
  });
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [member("m1"), member("m1"), member("m2")],
    opportunities: [],
    feed: [],
    stats: {},
    requests: [],
  } as unknown as ObsState;
  const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", { nowMs: at });
  const signups = computeTimeSeries(engine, state, "day", {}).series.signups.reduce((sum, point) => sum + point.value, 0);
  expect(signups).toBe(2);
});
