import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-location-alias", () => {
  test("mcp-listing-location-alias", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike in good shape.", priceCents: 1500, location: "Greenpoint" } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.neighborhood).toBe("Greenpoint");
    const listing = Object.freeze({ side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike in good shape.", priceCents: 1500, location: "Greenpoint" });
    const frozen = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing }, ["ntwrk"], host);
    expect(frozen.ok).toBe(true);
    expect(listing.location).toBe("Greenpoint");
    expect("neighborhood" in listing).toBe(false);
  });
});
