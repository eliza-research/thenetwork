import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import {
  rankExternalRecs,
  screenExternalRecommendation,
  type ExternalRecommendation,
} from "../src/externalRecs.ts";

const SAT_EVENING_MS = Date.UTC(2026, 4, 2, 23, 0, 0); // Sat 19:00 EDT in NYC
const NOW_MS = SAT_EVENING_MS - 3_600_000;

function makeRec(): ExternalRecommendation {
  const screened = screenExternalRecommendation(
    {
      id: "pottery-1",
      provider: "meetup",
      kind: "ExtPublicEvent",
      domain: "friendship",
      title: "Evening Pottery Workshop",
      summary: "Hands-on community clay workshop for beginners.",
      venue: "Williamsburg",
      startsAt: SAT_EVENING_MS,
      url: "https://www.meetup.com/nyc-clay/events/101/",
      tags: ["pottery", "crafts"],
    },
    "nyc",
    new SimClock(NOW_MS),
  );
  if (!screened.ok) throw new Error("Expected candidate to screen ok: " + screened.reason);
  return screened.rec;
}

describe("parseRecSlotMask prototype-key safety", () => {
  test("ignores Object.prototype keys in freeSlots day and daypart positions without throwing", () => {
    const rec = makeRec();

    expect(() =>
      rankExternalRecs(
        [rec],
        { domain: "friendship", city: "nyc", age: 25, freeSlots: ["free:constructor", "toString", "valueOf"] },
        NOW_MS,
      ),
    ).not.toThrow();

    expect(() =>
      rankExternalRecs(
        [rec],
        { domain: "friendship", city: "nyc", age: 25, freeSlots: ["sat_constructor", "fri:toString", "weekend_hasOwnProperty"] },
        NOW_MS,
      ),
    ).not.toThrow();
  });

  test("preserves valid slot scoring alongside prototype-named tokens", () => {
    const rec = makeRec();
    const withoutSlot = rankExternalRecs(
      [rec],
      { domain: "friendship", city: "nyc", age: 25, freeSlots: ["free:constructor"] },
      NOW_MS,
    );
    const withValidSlot = rankExternalRecs(
      [rec],
      { domain: "friendship", city: "nyc", age: 25, freeSlots: ["free:constructor", "sat_constructor"] },
      NOW_MS,
    );
    expect(withoutSlot).toHaveLength(1);
    expect(withValidSlot).toHaveLength(1);
    expect(withValidSlot[0]!.score).toBeGreaterThan(withoutSlot[0]!.score);
  });
});
