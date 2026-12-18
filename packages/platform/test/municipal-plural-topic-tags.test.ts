import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function tagsFor(title: string): string[] {
  const parsed = parseMunicipalOpenDataRows(
    [{ event_id: "nyc-1", event_name: title, description: "A public gathering.", location: "Riverside Park", start_time: "2026-11-17T15:00:00Z" }],
    "nyc",
    START_MS,
    1,
  );
  return parsed[0]?.tags ?? [];
}

describe("municipal topic tags read plural listing titles", () => {
  test("plural activity nouns keep their topic tags", () => {
    expect(tagsFor("Weekend Hikes and Trail Walks")).toContain("interest:hiking");
    expect(tagsFor("Evening Concerts in the Park")).toContain("interest:music");
    expect(tagsFor("Outdoor Movies and Film Screenings")).toContain("interest:film");
    expect(tagsFor("Community Gardens Cleanup")).toContain("interest:gardening");
    expect(tagsFor("Book Clubs and Author Talks")).toContain("interest:books");
    expect(tagsFor("Guided Walks and Bird Walks")).toContain("interest:outdoors");
    expect(tagsFor("Art Workshops and Sketch Classes")).toContain("art_type:visual_art");
    expect(tagsFor("Bike Rides and Bicycle Clinics")).toContain("interest:cycling");
  });

  test("singular titles and unrelated titles keep their current tags", () => {
    expect(tagsFor("Weekend Hike")).toContain("interest:hiking");
    expect(tagsFor("Evening Concert")).toContain("interest:music");
    expect(tagsFor("Riverside Cleanup Morning")).not.toContain("interest:hiking");
    expect(tagsFor("Chess Social")).toContain("interest:chess");
  });
});
