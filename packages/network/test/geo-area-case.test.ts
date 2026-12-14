import { describe, expect, test } from "vitest";
import { knownTravelMinutes, meetingSpot, nearbyVenues, neighborhood } from "../src/geo.ts";

describe("NYC area names that are not canonical case", () => {
  test("meetingSpot counts a lowercase area instead of dropping that participant", () => {
    const exact = meetingSpot(["Williamsburg", "Astoria"], "social");
    const lower = meetingSpot(["williamsburg", "Astoria"], "social");
    expect(lower?.venue.id).toBe(exact?.venue.id);
    expect(lower?.worst).toBe(exact?.worst);
    expect(Object.keys(lower?.minutes ?? {}).sort()).toEqual(["Astoria", "Williamsburg"]);
  });

  test("meetingSpot resolves every lowercase area, not the Midtown fallback", () => {
    const lower = meetingSpot(["williamsburg", "astoria"], "social");
    expect(lower?.venue.id).toBe("bryant-park");
    expect(lower?.worst).toBe(26);
  });

  test("nearbyVenues resolves a lowercase area to that neighborhood", () => {
    expect(nearbyVenues("williamsburg", [], 1)[0]?.name).toBe("Domino Park");
    expect(nearbyVenues(" Williamsburg ", [], 1)[0]?.name).toBe("Domino Park");
  });

  test("knownTravelMinutes resolves non-canonical names instead of reading them as unknown", () => {
    // Matching ranks and caps on this: an unresolved far pair used to slip past the travel cap,
    // and an unresolved near pair was dropped as infinitely far.
    expect(knownTravelMinutes("Williamsburg", "St. George")).toBe(79);
    expect(knownTravelMinutes("williamsburg", "st. george")).toBe(79);
    expect(knownTravelMinutes("hell’s kitchen", "Astoria")).toBe(knownTravelMinutes("Hell's Kitchen", "Astoria"));
    expect(knownTravelMinutes(" Williamsburg ", "astoria")).toBe(knownTravelMinutes("Williamsburg", "Astoria"));
    expect(knownTravelMinutes("nowhere real", "Astoria")).toBeUndefined();
    expect(knownTravelMinutes(undefined, "Astoria")).toBeUndefined();
  });

  test("neighborhood folds case, spacing and curly apostrophes; unknown stays Midtown", () => {
    expect(neighborhood("hell’s kitchen").name).toBe("Hell's Kitchen");
    expect(neighborhood("WEST  VILLAGE").name).toBe("West Village");
    expect(neighborhood("nowhere real").name).toBe("Midtown");
    expect(neighborhood(undefined).name).toBe("Midtown");
  });
});
