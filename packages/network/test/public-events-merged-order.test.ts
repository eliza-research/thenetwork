import { describe, expect, test } from "vitest";
import { readPublicEvents } from "../service/public-events.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";

const DAY = 86_400_000;

describe("readPublicEvents merged order", () => {
  test("catalog and external events come back in one chronological order", async () => {
    const now = Date.UTC(2026, 11, 16, 12, 0, 0);
    const catalogRow = {
      source: "nyc-parks", source_id: "118", city: "nyc",
      source_url: "https://example.com/parks/118", title: "Catalog event", venue: "Central Park",
      area: "Upper West Side", latitude: 40.78, longitude: -73.97,
      starts_at: new Date(now + 2 * DAY), ends_at: new Date(now + 2 * DAY + 3_600_000),
      checked_at: new Date(now), category: "events", tags: [], solo_all_ages: null, solo_minimum_age: null,
    };
    const externalRow = {
      id: "ext-1", city: "nyc", title: "External event", interest: "music", description: "",
      external_url: "https://example.com/ext-1",
      start_at: new Date(now + DAY), end_at: new Date(now + DAY + 3_600_000),
      venue_name: "A venue", venue_area: "Williamsburg", lat: 40.71, lon: -73.96,
    };
    const sql = ((strings: TemplateStringsArray) => {
      const text = strings.join("?");
      if (text.includes("network.public_events")) return Promise.resolve([catalogRow]);
      if (text.includes("platform.external_events")) return Promise.resolve([externalRow]);
      return Promise.resolve([]);
    }) as unknown as SQL;

    const events = await readPublicEvents(sql, now, "nyc");
    expect(events.map((event) => event.id)).toEqual(["external:ext-1", "nyc-parks:118"]);
    expect(events.map((event) => event.start)).toEqual([now + DAY, now + 2 * DAY]);
  });
});
