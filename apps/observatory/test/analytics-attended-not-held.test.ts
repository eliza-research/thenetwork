import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { buildAnalyticsEngineFromState } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

describe("buildAnalyticsEngineFromState first IRL meeting", () => {
  test("an attended status on a meeting that never happened is not a first IRL meeting", () => {
    const at = Date.UTC(2026, 11, 1, 12);
    const held = Array.from({ length: 6 }, (_, i) => `held-${i}`);
    const cancelled = Array.from({ length: 6 }, (_, i) => `cancelled-${i}`);
    const member = (id: string) => ({
      id, city: "nyc", minor: false, joinedAt: at - 30 * DAY,
      counters: { msgsIn: 1, proactive: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
    });
    const opp = (id: string, state: string, participants: string[]) => ({
      id, participants, state, category: "social", objective: "Meet", city: "nyc",
      status: Object.fromEntries(participants.map(p => [p, "attended"])), enjoyment: {},
      createdAt: at - DAY, meetingAt: at - HOUR, updatedAt: at,
    });
    const state = {
      clock: { now: at, start: at - 30 * DAY },
      members: [...held, ...cancelled].map(member),
      opportunities: [opp("opp-held", "COMPLETED", held), opp("opp-cancelled", "CANCELLED", cancelled)],
      feed: [], requests: [], stats: {},
    } as unknown as ObsState;
    const { engine } = buildAnalyticsEngineFromState(state, "friendship" as never);
    const funnel = engine.computeFunnel({ appId: "friendship" as never });
    expect(funnel.steps.find(s => s.stage === "first_irl_meeting")?.count).toBe(6);
  });
});
