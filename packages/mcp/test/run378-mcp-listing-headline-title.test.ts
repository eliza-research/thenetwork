import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-headline-title", () => {
  test("mcp-listing-headline-title", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"about": "I like quiet weekends and long walks.", "listing": {"side": "offering", "category": "items", "mode": "paid_in_person", "headline": "Bike for sale", "summary": "A sturdy city bike in good shape.", "priceCents": 1500}});
    const result = checkArgs("submit_profile", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.title).toBe("Bike for sale");
    expect("headline" in (input as Record<string, Record<string, unknown>>).listing).toBe(true);
    expect("title" in (input as Record<string, Record<string, unknown>>).listing).toBe(false);
    expect(checkArgs("my_photos", {"listing": {"side": "offering", "category": "items", "mode": "paid_in_person", "headline": "Bike for sale", "summary": "A sturdy city bike in good shape.", "priceCents": 1500}}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("submit_profile", {"about": "I like quiet weekends and long walks.", "listing": {"side": "offering", "category": "items", "mode": "paid_in_person", "headline": "bogus_alias_value", "summary": "A sturdy city bike in good shape.", "priceCents": 1500, "title": "Bike for sale"}}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.profileExtras?.listingDraft?.title).toBe("Bike for sale");
  });
});
