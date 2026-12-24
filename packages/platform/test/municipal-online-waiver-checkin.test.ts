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

describe("municipal online waiver and check-in", () => {
  test("keeps in-person rows whose waiver, form, check-in or payment is online, drops online events", () => {
    const parsed = parseMunicipalOpenDataRows([
      row("waiver", "Kayak Tour", "Sign the waiver online before arriving.", "Prospect Park"),
      row("checkin", "Bird Walk", "Online check-in opens at 8am.", "Central Park"),
      row("pay", "Park Cleanup", "Pay online or at the gate.", "Bryant Park"),
      row("form", "Sketch Class", "Complete the form online.", "NYPL"),
      row("online", "Online Workshop", "Sketching from home.", "Online"),
      row("virtual", "Virtual Birding Talk", "Join from home. Zoom link provided.", "Online"),
      row("webinar", "Webinar: Park History", "Watch live.", "Online"),
    ], "nyc", START_MS, 10);
    expect(parsed.map(c => c.id)).toEqual([
      "muni_nyc_waiver",
      "muni_nyc_checkin",
      "muni_nyc_pay",
      "muni_nyc_form",
    ]);
  });
});
