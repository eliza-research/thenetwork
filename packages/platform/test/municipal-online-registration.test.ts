import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 19, 12);
const row = (id: string, event_name: string, description: string, location: string) => ({
  event_id: id,
  event_name,
  description,
  location,
  start_time: "2026-11-20T15:00:00Z",
});

describe("municipal online registration", () => {
  test("keeps in-person rows whose registration is online, drops online events", () => {
    const parsed = parseMunicipalOpenDataRows([
      row("reg", "Bryant Park Sketch Class", "Free outdoor sketching. Online registration required.", "Bryant Park"),
      row("volunteer", "Park Cleanup", "Register online to volunteer.", "Central Park"),
      row("tickets", "Bird Walk", "Tickets available online.", "Prospect Park"),
      row("not-virtual", "Poetry Reading", "Not virtual - in person at the library.", "NYPL"),
      row("online", "Online Workshop", "Sketching from home.", "Online"),
      row("virtual", "Virtual Birding Talk", "Join from home. Zoom link provided.", "Online"),
      row("webinar", "Webinar: Park History", "Watch live.", "Online"),
    ], "nyc", START_MS, 10);
    expect(parsed.map(c => c.id)).toEqual([
      "muni_nyc_reg",
      "muni_nyc_volunteer",
      "muni_nyc_tickets",
      "muni_nyc_not-virtual",
    ]);
  });
});
