import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("platform-municipal-duplicate-rows", () => {
  test("platform-municipal-duplicate-rows", () => {
    const row = { guid: "1", title: "Park Cleanup", location: "Central Park" };
    expect(parseMunicipalOpenDataRows([row, { ...row }], "nyc" as never, Date.UTC(2026, 0, 1), 5)).toHaveLength(1);
    expect(parseMunicipalOpenDataRows([row, { ...row, guid: "2" }], "nyc" as never, Date.UTC(2026, 0, 1), 5)).toHaveLength(2);
  });
});
