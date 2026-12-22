import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same funnel event listed twice is one proposal in the analytics engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const event = (eventId: string) => ({
    eventId, occurredAt: at, appId: "ntwrk", city: "nyc",
    stage: "first_proposal", actorKey: eventId, channel: "organic",
    desireLane: "social", ageBand: "18+", isAdultVerified: true,
  });
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [], opportunities: [], feed: [], stats: {}, requests: [],
  } as unknown as ObsState;
  const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", {
    nowMs: at,
    funnelEvents: [event("e1"), event("e1"), event("e2")] as never,
  });
  const proposals = engine.slice({ metric: "proposals", granularity: "day", groupBy: [], filter: { appId: "ntwrk" } })
    .rows.reduce((sum, row) => sum + row.value, 0);
  expect(proposals).toBe(2);
});
