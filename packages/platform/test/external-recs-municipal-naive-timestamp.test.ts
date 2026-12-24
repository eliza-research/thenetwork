import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

// 2026-12-17 12:00 UTC; New York is on EST (UTC-5) then.
const NOW_MS = Date.UTC(2026, 11, 17, 12, 0, 0);

const row = (starttime: string) => ({
  guid: "evt-1",
  title: "Bryant Park Sketch Class",
  description: "Free outdoor sketching workshop for all ages.",
  location: "Bryant Park",
  starttime,
});

describe("municipal naive timestamps", () => {
  test("a floating timestamp without seconds is read in the city time zone", () => {
    const parsed = parseMunicipalOpenDataRows([row("2026-12-20T10:00")], "nyc", NOW_MS, 10);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.startsAt).toBe(Date.UTC(2026, 11, 20, 15, 0, 0));
  });

  test("a floating timestamp with microsecond precision is read in the city time zone", () => {
    const parsed = parseMunicipalOpenDataRows([row("2026-12-20 10:00:00.123456")], "nyc", NOW_MS, 10);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.startsAt).toBe(Date.UTC(2026, 11, 20, 15, 0, 0, 123));
  });

  test("a floating timestamp with seconds keeps its existing reading", () => {
    const parsed = parseMunicipalOpenDataRows([row("2026-12-20T10:00:00.000")], "nyc", NOW_MS, 10);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.startsAt).toBe(Date.UTC(2026, 11, 20, 15, 0, 0));
  });
});
