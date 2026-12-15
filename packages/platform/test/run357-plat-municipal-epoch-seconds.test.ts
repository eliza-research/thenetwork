import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("plat-municipal-epoch-seconds", () => {
  test("plat-municipal-epoch-seconds", () => {
    const now = Date.parse("2026-12-16T00:00:00Z");
    const start = Math.floor(Date.parse("2026-12-20T15:00:00Z") / 1000);
    const rows = [{ title: "Park sketch walk", link: "https://example.org/sketch", starttime: start, location: "Central Park" }];
    expect(parseMunicipalOpenDataRows(rows, "nyc", now, 10)[0]?.startsAt).toBe(start * 1000);
  });
});
