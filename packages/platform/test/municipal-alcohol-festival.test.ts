import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 19, 12, 0, 0);

describe("municipal alcohol festivals are not vetted all-ages", () => {
  test("beer and wine festivals lose vettedAllAges and the all_ages tag", () => {
    const rows = [
      {
        event_id: "nyc-beer-fest",
        event_name: "Craft Beer Festival",
        description: "Taste craft beer from local brewers all afternoon.",
        location: "Bryant Park",
        start_time: "2026-11-20T18:00:00Z",
      },
      {
        event_id: "nyc-wine-fest",
        event_name: "Wine Festival in the Park",
        description: "Wine pours and cheese on the lawn.",
        location: "Bryant Park",
        start_time: "2026-11-21T18:00:00Z",
      },
      {
        event_id: "nyc-beer-wine-fest",
        event_name: "Beer & Wine Festivals Weekend",
        description: "Two days of pours on the lawn.",
        location: "Bryant Park",
        start_time: "2026-11-22T18:00:00Z",
      },
      {
        event_id: "nyc-sketch",
        event_name: "Sketch class in the Park",
        description: "Sketching for all ages.",
        location: "Bryant Park",
        start_time: "2026-11-20T15:00:00Z",
      },
      {
        event_id: "nyc-harvest",
        event_name: "Harvest Festival",
        description: "Apple pressing, pumpkins, and folk music for all ages.",
        location: "Bryant Park",
        start_time: "2026-11-21T15:00:00Z",
      },
    ];
    const parsed = parseMunicipalOpenDataRows(rows, "nyc", START_MS, 10);
    expect(parsed.length).toBe(5);
    for (const item of parsed.slice(0, 3)) {
      expect(item.vettedAllAges).toBe(false);
      expect(item.tags).not.toContain("all_ages");
    }
    expect(parsed[3]!.vettedAllAges).toBe(true);
    expect(parsed[4]!.vettedAllAges).toBe(true);
  });
});
