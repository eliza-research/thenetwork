import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { MemberLifecycleRecord } from "../src/analytics/types.ts";
import { DAY, HOUR, SimClock } from "../src/clock.ts";

const START = Date.UTC(2026, 10, 1, 12, 0, 0);

function member(id: string, firstProposalAt?: number): MemberLifecycleRecord {
  return {
    memberKey: id,
    appId: "slop",
    city: "nyc",
    joinedAt: START,
    ageBand: "18+",
    ...(firstProposalAt !== undefined ? { firstProposalAt } : {}),
    activeDays: [0, 30],
  };
}

describe("computeCohortMatrix retention drivers", () => {
  test("a first proposal dated before joining is not a proposal within 48h of joining", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 31 * DAY) });
    const members: MemberLifecycleRecord[] = [];
    for (let i = 0; i < 5; i++) members.push(member(`early-${i}`, START + HOUR));
    for (let i = 0; i < 5; i++) members.push(member(`prejoin-${i}`, START - DAY));
    for (let i = 0; i < 5; i++) members.push(member(`none-${i}`));
    engine.ingestMembers(members);

    const { drivers } = engine.computeCohortMatrix();
    const within48h = drivers.find(d => d.driverId === "first_proposal_48h")!;
    expect(within48h.suppressed).toBe(false);
    expect(within48h.exposedCount).toBe(5);
    expect(within48h.baselineCount).toBe(10);

    const noMatch7d = drivers.find(d => d.driverId === "no_match_7d")!;
    expect(noMatch7d.suppressed).toBe(false);
    expect(noMatch7d.exposedCount).toBe(10);
    expect(noMatch7d.baselineCount).toBe(5);
  });
});
