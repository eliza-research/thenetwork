import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("missions Bandit caps with non-finite amounts", () => {
  it("rejects a NaN campaign micro-boost cap", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const res = engine.createCampaign({
      title: "Verified NYC IRL Check-In Mission", city: "nyc", microBoostCapCents: NaN,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("BANDIT_BOOST_CAP_EXCEEDED");
  });
  it("rejects a NaN boost and keeps the caps enforceable afterwards", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const camp = engine.createCampaign({
      title: "Verified NYC IRL Check-In Mission", city: "nyc", microBoostCapCents: 1_000,
    });
    if (!camp.ok) throw new Error(camp.code);
    const bad = engine.recordMicroBoost({
      campaignId: camp.campaign.campaignId, armId: "arm_a", amountCents: NaN,
    });
    expect(bad.ok).toBe(false);
    const good = engine.recordMicroBoost({
      campaignId: camp.campaign.campaignId, armId: "arm_a", amountCents: 900,
    });
    expect(good.ok).toBe(true);
    const over = engine.recordMicroBoost({
      campaignId: camp.campaign.campaignId, armId: "arm_a", amountCents: 200,
    });
    expect(over.ok).toBe(false);
    const stats = engine.getBoostStats();
    expect(Number.isFinite(stats.dailyBoostSpentCents)).toBe(true);
    expect(stats.dailyBoostSpentCents).toBe(900);
  });
});
