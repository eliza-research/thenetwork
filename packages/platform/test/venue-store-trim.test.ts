import { describe, expect, it } from "vitest";
import { hasFirstPartyVenueMetadata, listVisitedVenueIds, venueProviderIds, venueStatusFromDb } from "../src/venue-store.ts";

describe("venue store trimming", () => {
  it("normalises status and provider ids", () => {
    expect(venueStatusFromDb(" Closed_Permanent ")).toBe("closed_permanent");
    expect(venueProviderIds({ googlePlaceId: " place1 ", source: " google_places " } as never)).toEqual({ googlePlaceId: "place1", yelpId: undefined });
    expect(hasFirstPartyVenueMetadata({ source: " listing ", id: " yelp-1 " } as never)).toBe(false);
  });
  it("binds trimmed member lookup ids", async () => {
    const values: unknown[] = [];
    const sql = (strings: TemplateStringsArray, ...vals: unknown[]) => { values.push(...vals); return Promise.resolve([]); };
    (sql as never as { array: (v: unknown[]) => unknown[] }).array = (v: unknown[]) => v;
    await listVisitedVenueIds(sql as never, "ntwrk" as never, [" mem1 ", "mem1", ""]);
    const flat = values.flatMap(v => Array.isArray(v) ? v : [v]).filter((v): v is string => typeof v === "string");
    expect(flat.filter(v => v === "mem1")).toHaveLength(1);
  });
});
