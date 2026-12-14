import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("platform-municipal-stableid", () => {
  test("platform-municipal-stableid", () => {
    const rows = [{ title: "🎉🎉", location: "Park" }, { title: "🌳🌳", location: "Park" }] as never;
    const out = parseMunicipalOpenDataRows(rows, "nyc", 0, 10);
    expect(out[0]?.id).not.toBe(out[1]?.id);
  });
});
