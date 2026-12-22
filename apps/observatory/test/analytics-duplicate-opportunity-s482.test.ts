import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState, computeTimeSeries } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same opportunity listed twice is one proposal in the analytics engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const opp = (id: string) => ({
    id, source: "player", state: "PROPOSED", city: "nyc",
    participants: ["m1"], status: {}, enjoyment: {},
    createdAt: at, updatedAt: at,
  });
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [{
      id: "m1", city: "nyc", joined: true, joinedAt: at - 40 * 86_400_000, minor: false, state: "active",
      counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    }],
    opportunities: [opp("o1"), opp("o1"), opp("o2")],
    feed: [],
    stats: {},
    requests: [],
  } as unknown as ObsState;
  const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", { nowMs: at });
  const proposals = computeTimeSeries(engine, state, "day", {}).series.proposals.reduce((sum, point) => sum + point.value, 0);
  expect(proposals).toBe(2);
});
