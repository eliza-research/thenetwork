import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("municipal venue falls through an empty location to parknames", () => {
  test("an empty location does not shadow parknames or block the all-ages gate", () => {
    const parsed = parseMunicipalOpenDataRows(
      [
        {
          guid: "nyc-empty-location",
          title: "All-Ages Sketch Class",
          description: "Free outdoor sketching workshop for all ages.",
          location: "",
          parknames: "Bryant Park",
          starttime: "2026-11-20T15:00:00.000",
        },
        {
          guid: "nyc-blank-location",
          title: "All-Ages Chess Meetup",
          description: "Free outdoor chess boards for all ages.",
          location: "   ",
          parknames: "Washington Square Park",
          starttime: "2026-11-21T15:00:00.000",
        },
      ],
      "nyc",
      START_MS,
      10,
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.venue).toBe("Bryant Park");
    expect(parsed[0]!.vettedAllAges).toBe(true);
    expect(parsed[1]!.venue).toBe("Washington Square Park");
    expect(parsed[1]!.vettedAllAges).toBe(true);
  });

  test("a real location still wins over parknames", () => {
    const parsed = parseMunicipalOpenDataRows(
      [
        {
          guid: "nyc-real-location",
          title: "All-Ages Sketch Class",
          description: "Free outdoor sketching workshop for all ages.",
          location: "Bryant Park Reading Room",
          parknames: "Bryant Park",
          starttime: "2026-11-20T15:00:00.000",
        },
      ],
      "nyc",
      START_MS,
      10,
    );
    expect(parsed[0]!.venue).toBe("Bryant Park Reading Room");
    expect(parsed[0]!.vettedAllAges).toBe(true);
  });
});
