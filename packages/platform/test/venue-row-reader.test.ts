import { describe, expect, test } from "vitest";
import { getVenue } from "../src/venue-store.ts";
describe("venue row reader", () => {
  test("string booleans, invalid dates and malformed JSON columns read safely", async () => {
    const row = { id: "v1", name: "Cafe", city: "nyc", neighborhood: "Astoria", address: "1 Main", lat: "40.7", lon: "banana",
      category: "cafe", status: "active", price_tier: "2", age_min: "0", is_bar_only: "false", is_alcohol_centric: "false",
      all_ages: "true", alcohol_optional: "false", serves_vegetarian: "true", serves_vegan: "false", halal_friendly: "f",
      kosher_friendly: "0", gluten_free_friendly: "no", severe_allergen_safe: "false", wheelchair_accessible: "t",
      is_smoke_free: "false", separate_checks: "yes", walk_in_group_capacity: "12", reservation_required: "false",
      open_event_eligible: "1", noise_level: "quiet", live_music_at_night: "false", indoor: "true", outdoor: "false",
      weather_sensitive: "false", arrival_landmark: "", hours: "{bad json", hobbies: '["chess"]', cuisine_tags: "{}",
      source: "seed", verified_open_at: "banana", updated_at: new Date(5000), created_at: new Date(1000),
      closure_reports: "0", safety_score: "banana", transit_score: "4", persona_priors: "[1]" };
    const pool = (() => Promise.resolve([row])) as never;
    const venue = await getVenue(pool, "v1");
    expect(venue?.servesVegan).toBe(false);
    expect(venue?.isBarOnly).toBe(false);
    expect(venue?.wheelchairAccessible).toBe(true);
    expect(venue?.isSmokeFree).toBe(false);
    expect(venue?.lastVerifiedAt).toBe(5000);
    expect(venue?.hours).toEqual([]);
    expect(venue?.hobbies).toEqual(["chess"]);
    expect(venue?.cuisineTags).toEqual([]);
    expect(venue?.personaPriors).toEqual({});
    expect(venue?.lng).toBe(0);
    expect(venue?.safetyScore).toBe(8);
  });
});
