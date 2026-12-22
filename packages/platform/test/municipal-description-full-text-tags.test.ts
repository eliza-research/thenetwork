import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 11, 16, 14, 0, 0);
const pitch =
  "Neighbors gather at the community center for a relaxed afternoon together. ".repeat(4);

describe("municipal tags from the full description", () => {
  test("an interest stated past the 220-char summary still becomes a tag", () => {
    expect(pitch.length).toBeGreaterThan(220);
    const parsed = parseMunicipalOpenDataRows(
      [
        {
          event_id: "nyc-chess",
          event_name: "Weekend Gathering",
          description: `${pitch}Bring a board for rapid chess matches with neighbors.`,
          location: "Riverside Park",
          start_time: "2026-12-18T15:00:00Z",
        },
      ],
      "nyc",
      START_MS,
      10,
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.tags).toContain("interest:chess");
    expect(parsed[0]!.summary.length).toBeLessThanOrEqual(220);
  });

  test("a tag cue only in summary survives a generic description, and an empty description does not shadow summary", () => {
    const parsed = parseMunicipalOpenDataRows(
      [
        {
          event_id: "nyc-yoga",
          event_name: "Morning Gathering",
          description: "A friendly neighborhood meetup for everyone.",
          summary: "Sunrise yoga on the lawn.",
          location: "Riverside Park",
          start_time: "2026-12-18T15:00:00Z",
        },
        {
          event_id: "nyc-chess-empty",
          event_name: "Evening Gathering",
          description: "",
          summary: "Casual chess games under the lights.",
          location: "Riverside Park",
          start_time: "2026-12-18T16:00:00Z",
        },
      ],
      "nyc",
      START_MS,
      10,
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.tags).toContain("interest:yoga");
    expect(parsed[1]!.tags).toContain("interest:chess");
  });
});

describe("municipal safety checks read the full description", () => {
  test("an age/alcohol cue past char 220 is not vetted all-ages", () => {
    const parsed = parseMunicipalOpenDataRows(
      [{ event_id: "nyc-wine-chess", event_name: "Weekend Gathering",
         description: `${pitch}21+ wine tasting and chess for neighbors.`,
         location: "Riverside Park", start_time: "2026-12-18T15:00:00Z" }],
      "nyc", START_MS, 10);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.tags).toContain("interest:chess");
    expect(parsed[0]!.vettedAllAges).toBe(false);
  });
});
