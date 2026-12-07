import { describe, expect, it } from "vitest";
import { buildAnalyticsEngineFromState, toCityLocalDayHour } from "../src/analytics.ts";
import type { ObsState } from "../src/types.ts";

// 2026-12-07 is a Monday; 2026-12-06 is a Sunday.
const MON_19H_EST = Date.parse("2026-12-08T00:00:00Z"); // Mon 19:00 America/New_York
const SUN_22H30_EST = Date.parse("2026-12-07T03:30:00Z"); // Sun 22:30 America/New_York

describe("toCityLocalDayHour (observatory)", () => {
  it("reads the city's local day and hour, Sun=0", () => {
    expect(toCityLocalDayHour(MON_19H_EST, "nyc")).toEqual({ dayOfWeek: 1, hour: 19 });
    expect(toCityLocalDayHour(SUN_22H30_EST, "nyc")).toEqual({ dayOfWeek: 0, hour: 22 });
  });

  it("falls back to UTC for an unknown city", () => {
    expect(toCityLocalDayHour(MON_19H_EST, "nowhere")).toEqual({ dayOfWeek: 2, hour: 0 });
  });
});

function minimalState(feed: ObsState["feed"]): ObsState {
  return {
    env: {
      mode: "game",
      label: "test",
      dataset: "test",
      capabilities: { canStep: true, canIntervene: false, hiddenTruth: false, readOnly: true },
    },
    clock: { now: MON_19H_EST, start: MON_19H_EST, day: 1, playing: false, speed: 1, waitingForPlayer: false },
    members: [
      {
        id: "m1",
        name: "Alice",
        city: "nyc",
        state: "active",
        joined: true,
        joinedAt: MON_19H_EST,
        minor: false,
        counters: { msgsIn: 0, msgsOut: 0, proactive: 0, proposals: 0, accepted: 0, meetings: 0, enjoymentSum: 0, enjoymentN: 0 },
      },
    ],
    edges: [],
    opportunities: [],
    feed,
    stats: {
      members: 1, joined: 1, byCity: { nyc: 1 }, byState: {},
      messages: 0, inbound: 0, outbound: 0, proactive: 0,
      proposals: 0, proposalsBySource: {}, oppsByState: {},
      invites: 0, accepts: 0, declines: 0,
      meetingsScheduled: 0, meetingsHeld: 0, attended: 0, noShows: 0, cancelledWithNotice: 0,
      enjoymentSum: 0, enjoymentN: 0,
      blocks: 0, optOuts: 0, adversarialAttempts: 0, invariantViolations: 0, errors: 0,
      compatible: 0, unsafe: 0, oracleJudged: 0,
      edgesByType: {},
    },
    engineRuns: [],
    version: 1,
  } as unknown as ObsState;
}

describe("buildAnalyticsEngineFromState outreach heatmap", () => {
  it("buckets feed outreach in the member city's local day/hour, not UTC", () => {
    const { engine } = buildAnalyticsEngineFromState(
      minimalState([
        { seq: 1, t: MON_19H_EST, kind: "invite", text: "invite", members: ["m1"] },
        { seq: 2, t: SUN_22H30_EST, kind: "message", text: "message", members: ["m1"] },
      ]),
      "ntwrk",
    );
    const heatmap = engine.computeOutreachHeatmap();
    const cell = (dow: number, hour: number) =>
      heatmap.cells.find((c) => c.dayOfWeek === dow && c.hour === hour)!;
    expect(heatmap.totalSent).toBe(2);
    expect(cell(1, 19).sent).toBe(1);
    expect(cell(0, 22).sent).toBe(1);
    // The old UTC (and observatory Mon=0) buckets stay empty.
    expect(cell(2, 0).sent).toBe(0);
    expect(cell(6, 3).sent).toBe(0);
  });
});
