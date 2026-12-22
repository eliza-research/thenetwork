import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same request listed twice is one intent-demand signal in the analytics engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const request = (id: string) => ({
    id, memberId: "m1", kind: "plans", category: "food", label: "a social request",
    outcome: "open", tries: 0, openedAt: at, ageHours: 0,
  });
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [], opportunities: [], feed: [], stats: {},
    requests: [request("r1"), request("r1"), request("r2")],
  } as unknown as ObsState;
  const { intentDemand } = buildAnalyticsEngineFromState(state, "ntwrk", { nowMs: at });
  const open = intentDemand.reduce((sum, signal) => sum + signal.openRequests7d, 0);
  expect(open).toBe(2);
});
