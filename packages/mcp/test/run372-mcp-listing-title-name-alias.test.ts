import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-title-name-alias", () => {
  test("mcp-listing-title-name-alias", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", mode: "paid_in_person", name: "Bike for sale", summary: "A sturdy city bike in good shape.", priceCents: 1500 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.title).toBe("Bike for sale");
    const listing = Object.freeze({ side: "offering", category: "items", mode: "paid_in_person", name: "Bike for sale", summary: "A sturdy city bike in good shape.", priceCents: 1500 });
    const frozen = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing }, ["ntwrk"], host);
    expect(frozen.ok).toBe(true);
    expect(listing.name).toBe("Bike for sale");
    expect("title" in listing).toBe(false);
  });
});
