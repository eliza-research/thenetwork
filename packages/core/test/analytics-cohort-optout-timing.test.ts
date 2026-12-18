import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { MemberLifecycleRecord } from "../src/analytics/types.ts";
import { DAY, SimClock } from "../src/clock.ts";

const START = Date.UTC(2026, 9, 5, 12, 0, 0);

function member(partial: Partial<MemberLifecycleRecord> & Pick<MemberLifecycleRecord, "memberKey">): MemberLifecycleRecord {
  return {
    appId: "slop",
    city: "nyc",
    joinedAt: START,
    ageBand: "18+",
    activeDays: [1, 7, 30],
    ...partial,
  };
}

describe("computeCohortMatrix opt-out timing", () => {
  test("an opt-out after the horizon does not erase retention at that horizon", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 90 * DAY) });
    const members: MemberLifecycleRecord[] = [];
    for (let i = 0; i < 5; i++) members.push(member({ memberKey: `late_${i}`, optedOutAt: START + 60 * DAY }));
    for (let i = 0; i < 5; i++) members.push(member({ memberKey: `early_${i}`, optedOutAt: START + 10 * DAY }));
    engine.ingestMembers(members);

    const cohorts = engine.computeCohortMatrix({ appId: "slop" });
    expect(cohorts.rows).toHaveLength(1);
    expect(cohorts.rows[0]?.cohortSize).toBe(10);
    // Both halves were still members at day 7; only the late half was at day 30.
    expect(cohorts.rows[0]?.retention[7]).toBe(1);
    expect(cohorts.rows[0]?.retention[30]).toBe(0.5);
  });
});
