import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const NOW_MS = Date.UTC(2026, 10, 20, 14, 0, 0);

describe("municipal events dated on a day that does not exist", () => {
  test("a naive November 31 start is not moved to December 1", () => {
    const parsed = parseMunicipalOpenDataRows([{
      event_id: "nyc-impossible-day",
      event_name: "Riverside Cleanup Morning",
      description: "Volunteers tidy the river walk together.",
      location: "Riverside Park",
      start_time: "2026-11-31T15:00:00",
    }], "nyc", NOW_MS, 5);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.startsAt).toBeUndefined();
  });

  test("a zoned February 31 start is not moved into March", () => {
    const parsed = parseMunicipalOpenDataRows([{
      event_id: "nyc-impossible-zoned-day",
      event_name: "Riverside Cleanup Morning",
      description: "Volunteers tidy the river walk together.",
      location: "Riverside Park",
      start_time: "2027-02-31T15:00:00Z",
    }], "nyc", Date.UTC(2027, 1, 20, 14, 0, 0), 5);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.startsAt).toBeUndefined();
  });

  test("a real November 30 start still reads in the city time zone", () => {
    const parsed = parseMunicipalOpenDataRows([{
      event_id: "nyc-real-day",
      event_name: "Riverside Cleanup Morning",
      description: "Volunteers tidy the river walk together.",
      location: "Riverside Park",
      start_time: "2026-11-30T15:00:00",
    }], "nyc", NOW_MS, 5);
    expect(parsed[0]!.startsAt).toBe(Date.UTC(2026, 10, 30, 20, 0, 0));
  });
});
