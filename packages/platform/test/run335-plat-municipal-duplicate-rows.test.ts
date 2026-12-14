import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("plat-municipal-duplicate-rows", () => {
  test("plat-municipal-duplicate-rows", () => {
    const now = Date.UTC(2026, 11, 15); const row = { guid: "e1", title: "Chess in the park", location: "Bryant Park", starttime: "2026-12-20T18:00:00Z" };
    expect(parseMunicipalOpenDataRows([row, { ...row }], "nyc", now, 10).length).toBe(1);
    expect(parseMunicipalOpenDataRows([row, { ...row, guid: "e2" }], "nyc", now, 10).length).toBe(2); const noGuid = { title: row.title, location: row.location, starttime: row.starttime }; expect(parseMunicipalOpenDataRows([noGuid, { ...noGuid }], "nyc", now, 10).length).toBe(1); expect(parseMunicipalOpenDataRows([noGuid, { ...noGuid, starttime: "2026-12-21T18:00:00Z" }], "nyc", now, 10).length).toBe(2);
  });
});
