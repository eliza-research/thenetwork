import { describe, expect, test } from "vitest";
import { AnalyticsEngine } from "../src/analytics/engine.ts";
import type { FunnelEvent, OutreachTelemetryRecord } from "../src/analytics/types.ts";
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

  test("triples whose separator-joined keys collide stay on separate rows", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 45 * 24 * 60 * MINUTE) });
    engine.ingestEvents([
      event({ eventId: "e1", occurredAt: START, stage: "site_visit", actorKey: "a1", channel: "email|cmp", campaignId: "pipe", spendCents: 700 }),
      event({ eventId: "e2", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a1", channel: "email|cmp", campaignId: "pipe", isAdultVerified: true }),
      event({ eventId: "e3", occurredAt: START, stage: "site_visit", actorKey: "a2", channel: "email", campaignId: "cmp|pipe", spendCents: 300 }),
      event({ eventId: "e4", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a2", channel: "email", campaignId: "cmp|pipe", isAdultVerified: true }),
    ]);

    const rows = engine.computeAttribution({ appId: "love" }, "last_touch");
    expect(rows).toHaveLength(2);
    const first = rows.find(r => r.channel === "email|cmp" && r.campaignId === "pipe")!;
    const second = rows.find(r => r.channel === "email" && r.campaignId === "cmp|pipe")!;
    expect(first.spendCents).toBe(700);
    expect(first.visits).toBe(1);
    expect(first.verifiedAdultSignups).toBe(1);
    expect(first.cacCents).toBe(700);
    expect(second.spendCents).toBe(300);
    expect(second.visits).toBe(1);
    expect(second.verifiedAdultSignups).toBe(1);
    expect(second.cacCents).toBe(300);
  });

  test("a separator in campaignId or desireLane does not merge attribution rows", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START + 45 * 24 * 60 * MINUTE) });
    engine.ingestEvents([
      event({ eventId: "e1", occurredAt: START, stage: "site_visit", actorKey: "a1", channel: "email", campaignId: "cmp|lane", desireLane: "soulmate", spendCents: 700 }),
      event({ eventId: "e2", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a1", channel: "email", campaignId: "cmp|lane", desireLane: "soulmate", isAdultVerified: true }),
      event({ eventId: "e3", occurredAt: START, stage: "site_visit", actorKey: "a2", channel: "email", campaignId: "cmp", desireLane: "lane|soulmate", spendCents: 300 }),
      event({ eventId: "e4", occurredAt: START + 20 * MINUTE, stage: "signup_verified", actorKey: "a2", channel: "email", campaignId: "cmp", desireLane: "lane|soulmate", isAdultVerified: true }),
    ]);

    const rows = engine.computeAttribution({ appId: "love" }, "last_touch");
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.campaignId === "cmp|lane" && r.desireLane === "soulmate")?.cacCents).toBe(700);
    expect(rows.find(r => r.campaignId === "cmp" && r.desireLane === "lane|soulmate")?.cacCents).toBe(300);
  });

  test("template lift rows whose separator-joined keys collide stay separate", () => {
    const engine = new AnalyticsEngine({ clock: new SimClock(START) });
    const record = (partial: Partial<OutreachTelemetryRecord>): OutreachTelemetryRecord => ({
      occurredAt: START,
      appId: "love",
      city: "nyc",
      channel: "sms",
      localDayOfWeek: 1,
      localHour: 12,
      sent: 0,
      delivered: 0,
      clicked: 0,
      replied: 0,
      converted: 0,
      stopped: 0,
      bounced: 0,
      rateLimited429: 0,
      ...partial,
    });
    engine.ingestOutreach([
      record({ templateId: "welcome|v2", personaId: "host", sent: 10, delivered: 10, replied: 5, converted: 2 }),
      record({ templateId: "welcome", personaId: "v2|host", sent: 4, delivered: 4, replied: 1, converted: 0 }),
    ]);

    const lift = engine.computeOutreachHeatmap({ appId: "love" }).templateLift;
    expect(lift).toHaveLength(2);
    const first = lift.find(r => r.templateId === "welcome|v2" && r.personaId === "host")!;
    const second = lift.find(r => r.templateId === "welcome" && r.personaId === "v2|host")!;
    expect(first.sent).toBe(10);
    expect(first.replyRate).toBe(0.5);
    expect(first.conversionRate).toBe(0.2);
    expect(second.sent).toBe(4);
    expect(second.replyRate).toBe(0.25);
    expect(second.conversionRate).toBe(0);
  });
});
