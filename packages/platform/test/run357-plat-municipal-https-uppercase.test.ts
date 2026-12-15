import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("plat-municipal-https-uppercase", () => {
  test("plat-municipal-https-uppercase", () => {
    const now = Date.parse("2026-12-16T00:00:00Z");
    const rows = [{ title: "Park sketch walk", link: "HTTPS://example.org/sketch", starttime: "2026-12-20T15:00:00Z", location: "Central Park" }];
    expect(parseMunicipalOpenDataRows(rows, "nyc", now, 10)[0]?.url).toBe("https://example.org/sketch");
  });
});
