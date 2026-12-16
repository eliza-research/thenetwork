import { describe, expect, it } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { MissionsEngine } from "../src/missions.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

describe("missions campaign tier payouts with non-finite amounts", () => {
  it.each([
    ["tier2D7Cents", NaN],
    ["tier2D7Cents", Infinity],
    ["tier3D14Cents", NaN],
    ["tier3D14Cents", Infinity],
    ["tier4D30Cents", NaN],
    ["tier4D30Cents", -Infinity],
  ] as const)("rejects a non-finite %s instead of storing it on the campaign", (field, value) => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const res = engine.createCampaign({
      title: "Verified NYC IRL Check-In Mission",
      city: "nyc",
      [field]: value,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("TIER_PAYOUT_NOT_FINITE");
  });

  it("still accepts finite tier payouts, clamping negatives to zero as before", () => {
    const engine = new MissionsEngine({ clock: new SimClock(START_MS) });
    const res = engine.createCampaign({
      title: "Verified NYC IRL Check-In Mission",
      city: "nyc",
      tier2D7Cents: 500.9,
      tier3D14Cents: -250,
      tier4D30Cents: 1_500,
    });
    if (!res.ok) throw new Error(res.code);
    expect(res.campaign.tier2D7Cents).toBe(500);
    expect(res.campaign.tier3D14Cents).toBe(0);
    expect(res.campaign.tier4D30Cents).toBe(1_500);
  });
});
