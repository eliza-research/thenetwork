import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { Rng } from "../../core/src/rng.ts";
import { MissionsEngine } from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function createWithRules(rulesText: string) {
  const engine = new MissionsEngine({ clock: new SimClock(START_MS), rng: new Rng("ftc-plural") });
  return engine.createCampaign({
    title: "Neighborhood Check-In Mission",
    city: "nyc",
    tier1PayoutCents: 0,
    rulesText,
  });
}

describe("FTC sentiment guard reads plural rule phrasings", () => {
  test("plural sentiment conditions are refused at campaign creation", () => {
    for (const rulesText of [
      "Leave only 5 stars to earn the payout.",
      "Positive reviews required for payment.",
      "Favorable sentiments required for payment.",
      "No negative review may be posted.",
      "Reviews must be positive to earn the payout.",
    ]) {
      const result = createWithRules(rulesText);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("FTC_PART_465");
    }
  });

  test("existing singular phrasings stay refused and neutral rules pass", () => {
    for (const rulesText of [
      "Leave only 5-star ratings to earn the payout.",
      "A positive review required for payment.",
      "No negative reviews may be posted.",
    ]) {
      const result = createWithRules(rulesText);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("FTC_PART_465");
    }
    expect(createWithRules("Check in at the venue and upload a photo of the storefront.").ok).toBe(true);
    expect(createWithRules("Share an honest review of your visit.").ok).toBe(true);
  });
});
