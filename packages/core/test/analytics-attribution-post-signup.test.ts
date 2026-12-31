import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { FunnelEvent } from "../src/analytics/types.ts";
import { SimClock } from "../src/clock.ts";

const START = Date.UTC(2026, 10, 1, 12, 0, 0);
const MINUTE = 60_000;

function event(partial: Partial<FunnelEvent> & Pick<FunnelEvent, "eventId" | "occurredAt" | "stage" | "actorKey">): FunnelEvent {
  return {
    appId: "love",
    city: "nyc",
    desireLane: "soulmate_dating",
    ageBand: "18+",
    ...partial,
  };
}

describe("computeAttribution touch eligibility", () => {
  test("a touch after the verified signup does not take last-touch or linear credit for it", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 45 * 24 * 60 * MINUTE) });
    engine.ingestEvents([
      event({ eventId: "e1", occurredAt: START, stage: "site_visit", actorKey: "a1", channel: "tiktok", campaignId: "cmp_tt" }),
      event({ eventId: "e2", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a1", channel: "tiktok", campaignId: "cmp_tt", isAdultVerified: true }),
      event({ eventId: "e3", occurredAt: START + 60 * MINUTE, stage: "site_visit", actorKey: "a1", channel: "qr_street", campaignId: "cmp_qr" }),
      event({ eventId: "e4", occurredAt: START + 2 * 60 * MINUTE, stage: "first_irl_meeting", actorKey: "a1", channel: "qr_street", campaignId: "cmp_qr" }),
    ]);

    for (const model of ["first_touch", "last_touch", "linear"] as const) {
      const rows = engine.computeAttribution({ appId: "love" }, model);
      const tiktok = rows.find(r => r.channel === "tiktok")!;
      const qr = rows.find(r => r.channel === "qr_street")!;
      expect(tiktok.verifiedAdultSignups, model).toBe(1);
      expect(tiktok.firstMeetings, model).toBe(1);
      expect(qr.verifiedAdultSignups, model).toBe(0);
      expect(qr.firstMeetings, model).toBe(0);
      expect(qr.visits, model).toBe(1);
    }
  });

  test("a signup whose only touch came afterwards stays uncredited", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 45 * 24 * 60 * MINUTE) });
    engine.ingestEvents([
      event({ eventId: "e1", occurredAt: START, stage: "signup_verified", actorKey: "a1", channel: "direct", campaignId: "organic", isAdultVerified: true }),
      event({ eventId: "e2", occurredAt: START + 60 * MINUTE, stage: "site_visit", actorKey: "a1", channel: "qr_street", campaignId: "cmp_qr" }),
    ]);

    const rows = engine.computeAttribution({ appId: "love" }, "last_touch");
    expect(rows.reduce((sum, r) => sum + r.verifiedAdultSignups, 0)).toBe(0);
    expect(rows.find(r => r.channel === "qr_street")?.visits).toBe(1);
  });

  test("a meeting or D30 retention before the verified signup is not credited to its touch", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 45 * 24 * 60 * MINUTE) });
    engine.ingestEvents([
      event({ eventId: "e0", occurredAt: START - 2 * 60 * MINUTE, stage: "first_irl_meeting", actorKey: "a1", channel: "tiktok", campaignId: "cmp_tt" }),
      event({ eventId: "e0b", occurredAt: START - 60 * MINUTE, stage: "retained_d30", actorKey: "a1", channel: "tiktok", campaignId: "cmp_tt" }),
      event({ eventId: "e1", occurredAt: START, stage: "site_visit", actorKey: "a1", channel: "tiktok", campaignId: "cmp_tt" }),
      event({ eventId: "e2", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a1", channel: "tiktok", campaignId: "cmp_tt", isAdultVerified: true }),
      event({ eventId: "f1", occurredAt: START, stage: "site_visit", actorKey: "a2", channel: "qr_street", campaignId: "cmp_qr" }),
      event({ eventId: "f2", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a2", channel: "qr_street", campaignId: "cmp_qr", isAdultVerified: true }),
      event({ eventId: "f3", occurredAt: START + 2 * 60 * MINUTE, stage: "first_irl_meeting", actorKey: "a2", channel: "qr_street", campaignId: "cmp_qr" }),
    ]);

    const rows = engine.computeAttribution({ appId: "slop" }, "last_touch");
    const tiktok = rows.find(r => r.channel === "tiktok")!;
    const qr = rows.find(r => r.channel === "qr_street")!;
    expect(tiktok.verifiedAdultSignups).toBe(1);
    expect(tiktok.firstMeetings).toBe(0);
    expect(tiktok.retainedD30).toBe(0);
    expect(qr.firstMeetings).toBe(1);
  });
});
