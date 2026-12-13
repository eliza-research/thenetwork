import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

describe("mission tier non-finite", () => {
  test("NaN and Infinity tiers use the defaults", () => {
    const engine = new MissionsEngine({ clock: new SimClock(Date.UTC(2026, 0, 15)) });
    const res = engine.createCampaign({
      title: "Verified NYC IRL Check-In Mission",
      city: "nyc",
      tier2D7Cents: NaN,
      tier3D14Cents: Infinity,
      tier4D30Cents: 2_000,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.campaign.tier2D7Cents).toBe(500);
      expect(res.campaign.tier3D14Cents).toBe(1_000);
      expect(res.campaign.tier4D30Cents).toBe(2_000);
    }
  });
});
