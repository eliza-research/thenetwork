import { expect, test } from "vitest";
import { buildAnalyticsEngineFromState } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

test("the same feed item listed twice is one outreach record in the engine", () => {
  const at = Date.UTC(2026, 11, 8, 3, 0, 0);
  const item = { seq: 7, t: at, kind: "message", text: "hello", members: ["m1"] };
  const state = {
    clock: { now: at, start: at - 40 * 86_400_000 },
    members: [{
      id: "m1", city: "nyc", joined: true, joinedAt: at - 40 * 86_400_000, minor: false, state: "active",
      counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    }],
    opportunities: [],
    feed: [item, { ...item }, { seq: 8, t: at, kind: "message", text: "again", members: ["m1"] }],
    stats: {},
    requests: [],
  } as unknown as ObsState;
  const { engine } = buildAnalyticsEngineFromState(state, "ntwrk", { nowMs: at });
  const sent = engine.computeOutreachHeatmap({ appId: "ntwrk" }).cells.reduce((sum, c) => sum + c.sent, 0);
  expect(sent).toBe(2);
});
