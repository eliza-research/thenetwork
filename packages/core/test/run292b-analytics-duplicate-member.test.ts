import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { MemberLifecycleRecord } from "../src/analytics/types.ts";

describe("duplicate member ingest", () => {
  test("the same member ingested repeatedly stays suppressed", () => {
    const now = Date.UTC(2026, 0, 15);
    const engine = new AnalyticsEngine({ clock: new SimClock(now), kFloor: 5 });
    const member: MemberLifecycleRecord = {
      memberKey: "same-person",
      appId: "slop",
      city: "nyc",
      joinedAt: now - 40 * 86_400_000,
      ageBand: "18+",
      activeDays: [30],
    };
    engine.ingestMembers([member, member, member, member, member, member]);
    const matrix = engine.computeCohortMatrix();
    expect(matrix.rows).toHaveLength(1);
    expect(matrix.rows[0]?.suppressed).toBe(true);
    expect(matrix.rows[0]?.cohortSize).toBe(0);
  });
});
