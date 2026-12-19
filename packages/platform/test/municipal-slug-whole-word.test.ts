import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

const NEUTRAL = {
  event_id: "nyc-neutral",
  event_name: "Riverside Cleanup Morning",
  description: "Volunteers tidy the river walk together.",
  location: "Riverside Park",
  start_time: "2026-11-17T15:00:00Z",
};

describe("municipal candidate scoring matches query slugs as whole words", () => {
  test("a slug inside another word does not outrank an earlier neutral event", () => {
    const party = {
      event_id: "nyc-party",
      event_name: "Library Window Display",
      description: "Seasonal window arrangement by local librarians.",
      location: "Maple Street",
      start_time: "2026-11-18T15:00:00Z",
    };
    const parsed = parseMunicipalOpenDataRows([party, NEUTRAL], "nyc", START_MS, 1, ["interest:play"]);
    expect(parsed.map(c => c.id)).toEqual(["muni_nyc_nyc-neutral"]);
  });

  test("a whole-word slug still outranks an earlier neutral event", () => {
    const artsWalk = {
      event_id: "nyc-arts",
      event_name: "Play Reading Circle",
      description: "Neighbors read a short script aloud together.",
      location: "Maple Street",
      start_time: "2026-11-18T15:00:00Z",
    };
    const parsed = parseMunicipalOpenDataRows([NEUTRAL, artsWalk], "nyc", START_MS, 1, ["interest:play"]);
    expect(parsed.map(c => c.id)).toEqual(["muni_nyc_nyc-arts"]);
  });
});
