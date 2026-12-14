import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { FunnelEvent } from "../src/analytics/types.ts";
import { SimClock } from "../src/clock.ts";

const START = Date.UTC(2026, 10, 1, 12, 0, 0);

function event(partial: Partial<FunnelEvent> & Pick<FunnelEvent, "eventId" | "occurredAt" | "stage" | "actorKey">): FunnelEvent {
  return { appId: "slop", city: "nyc", desireLane: "friend", ageBand: "18+", ...partial };
}

describe("computeAttribution row keys", () => {
  test("channel/campaign pairs that join to the same string stay separate rows", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START) });
    engine.ingestEvents([
      event({ eventId: "e1", occurredAt: START, stage: "site_visit", actorKey: "a1", channel: "ads|spring", campaignId: "launch", spendCents: 1000 }),
      event({ eventId: "e2", occurredAt: START + 1, stage: "signup_verified", actorKey: "a1", channel: "ads|spring", campaignId: "launch", isAdultVerified: true }),
      event({ eventId: "e3", occurredAt: START, stage: "site_visit", actorKey: "a2", channel: "ads", campaignId: "spring|launch", spendCents: 2000 }),
      event({ eventId: "e4", occurredAt: START + 1, stage: "signup_verified", actorKey: "a2", channel: "ads", campaignId: "spring|launch", isAdultVerified: true }),
    ]);
    const rows = engine.computeAttribution({ appId: "slop" }, "last_touch");
    expect(rows).toHaveLength(2);
    const a = rows.find(r => r.channel === "ads|spring" && r.campaignId === "launch")!;
    const b = rows.find(r => r.channel === "ads" && r.campaignId === "spring|launch")!;
    expect(a).toMatchObject({ visits: 1, verifiedAdultSignups: 1, spendCents: 1000, cacCents: 1000 });
    expect(b).toMatchObject({ visits: 1, verifiedAdultSignups: 1, spendCents: 2000, cacCents: 2000 });
  });
});
