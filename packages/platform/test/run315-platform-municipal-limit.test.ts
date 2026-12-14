import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("platform-municipal-limit", () => {
  test("platform-municipal-limit", () => {
    const rows = [{ title: "Chess", location: "Park" }] as never;
    expect(parseMunicipalOpenDataRows(rows, "nyc", 0, Number.NaN)).toHaveLength(0);
    expect(parseMunicipalOpenDataRows(rows, "nyc", 0, 1)).toHaveLength(1);
  });
});
