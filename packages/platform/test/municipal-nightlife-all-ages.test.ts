import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

const row = (event_name: string, description: string) => ({
  event_id: event_name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
  event_name,
  description,
  location: "Riverside Park Pavilion",
  start_time: "2026-11-17T15:00:00Z",
});

describe("municipal nightlife cues are not vetted all-ages", () => {
  test("happy hour, pub, tavern, brewpub and nightlife events are not vetted for minors", () => {
    const parsed = parseMunicipalOpenDataRows([
      row("Happy Hour Social", "Neighbors meet for happy hour specials."),
      row("Pub Quiz Night", "Teams answer trivia at the pub."),
      row("Tavern Trivia Social", "Trivia hosted by the tavern."),
      row("Brewpub Social", "A social evening at the brewpub."),
      row("Downtown Nightlife Social", "Explore downtown nightlife together."),
    ], "nyc", START_MS, 10);
    expect(parsed).toHaveLength(5);
    for (const candidate of parsed) {
      expect(candidate.vettedAllAges).toBe(false);
      expect(candidate.tags).not.toContain("all_ages");
    }
  });

  test("a neutral public event is still vetted all-ages", () => {
    const parsed = parseMunicipalOpenDataRows([
      row("Riverside Cleanup Morning", "Volunteers tidy the river walk together."),
    ], "nyc", START_MS, 10);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.vettedAllAges).toBe(true);
  });
});
