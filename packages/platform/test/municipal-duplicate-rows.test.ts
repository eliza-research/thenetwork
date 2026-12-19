import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);
const row = (id: string, title: string, day: string) => ({
  event_id: id,
  event_name: title,
  description: "Free public event.",
  location: "Riverside Park",
  start_time: `2026-11-${day}T15:00:00Z`,
});

describe("parseMunicipalOpenDataRows duplicate rows", () => {
  test("a repeated row id takes one candidate slot, not two", () => {
    const parsed = parseMunicipalOpenDataRows(
      [row("nyc-1", "Chess Morning", "17"), row("nyc-1", "Chess Morning", "17"), row("nyc-2", "Book Club", "18")],
      "nyc", START_MS, 2,
    );
    expect(parsed.map(c => c.id)).toEqual(["muni_nyc_nyc-1", "muni_nyc_nyc-2"]);
  });

  test("ranked parsing also returns each id once", () => {
    const parsed = parseMunicipalOpenDataRows(
      [row("nyc-1", "Chess Morning", "17"), row("nyc-1", "Chess Morning", "17")],
      "nyc", START_MS, 10, ["interest:chess"],
    );
    expect(parsed.map(c => c.id)).toEqual(["muni_nyc_nyc-1"]);
  });
});
