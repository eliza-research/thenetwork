import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState, computeTimeSeries } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same participant listed twice on one opportunity is one proposal in the analytics engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [{
      id: "m1", city: "nyc", joined: true, joinedAt: at - 40 * 86_400_000, minor: false, state: "active",
      counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    }, {
      id: "m2", city: "nyc", joined: true, joinedAt: at - 40 * 86_400_000, minor: false, state: "active",
      counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    }],
    opportunities: [{
      id: "o1", source: "player", state: "PROPOSED", city: "nyc",
      participants: ["m1", "m1", "m2"], status: {}, enjoyment: {},
      createdAt: at, updatedAt: at,
    }],
    feed: [],
    stats: {},
    requests: [],
  } as unknown as ObsState;
  const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", { nowMs: at });
  const proposals = computeTimeSeries(engine, state, "day", {}).series.proposals.reduce((sum, point) => sum + point.value, 0);
  expect(proposals).toBe(2);
});
