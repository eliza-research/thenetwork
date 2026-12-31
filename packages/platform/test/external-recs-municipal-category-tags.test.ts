import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("municipal category tags are slugs", () => {
  test("display-text categories do not emit spaced tags", () => {
    const [candidate] = parseMunicipalOpenDataRows(
      [
        {
          event_id: "nyc-categories",
          event_name: "Riverside Cleanup Morning",
          description: "Volunteers tidy the river walk together.",
          location: "Riverside Park",
          start_time: "2026-11-17T15:00:00Z",
          categories: "Fitness|All Ages|Arts & Culture",
        },
      ],
      "nyc",
      START_MS,
      5,
    );
    expect(candidate).toBeDefined();
    expect(candidate!.tags).toContain("fitness");
    expect(candidate!.tags).toContain("arts_culture");
    expect(candidate!.tags.filter(t => t === "all_ages")).toHaveLength(1);
    expect(candidate!.tags.some(t => t.includes(" "))).toBe(false);
  });
});
