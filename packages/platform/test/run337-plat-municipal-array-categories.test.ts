import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("plat-municipal-array-categories", () => {
  test("plat-municipal-array-categories", () => {
    const now = Date.UTC(2026, 11, 15, 12);
    const row = { guid: "e1", title: "Park Cleanup", description: "Community cleanup", location: "Central Park", starttime: new Date(now + 86400000).toISOString(), categories: ["Volunteering", "Outdoors"] };
    const out = parseMunicipalOpenDataRows([row], "nyc" as never, now, 10);
    expect(out[0]?.tags).toContain("volunteering");
    const out2 = parseMunicipalOpenDataRows([{ ...row, categories: ["Volunteering, Outdoors"] }], "nyc" as never, now, 10); expect(out2[0]?.tags).toContain("volunteering"); expect(out2[0]?.tags).toContain("outdoors");
  });
});
