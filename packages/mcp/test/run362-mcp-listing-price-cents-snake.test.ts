import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-price-cents-snake", () => {
  test("mcp-listing-price-cents-snake", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike in good shape.", price_cents: 1500 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.priceCents).toBe(1500);
  });
});
