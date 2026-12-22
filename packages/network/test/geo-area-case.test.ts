import { describe, expect, test } from "vitest";
import { meetingSpot, nearbyVenues, neighborhood } from "../src/geo.ts";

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

  test("neighborhood folds case, spacing and curly apostrophes; unknown stays Midtown", () => {
    expect(neighborhood("hell’s kitchen").name).toBe("Hell's Kitchen");
    expect(neighborhood("WEST  VILLAGE").name).toBe("West Village");
    expect(neighborhood("nowhere real").name).toBe("Midtown");
    expect(neighborhood(undefined).name).toBe("Midtown");
  });
});
