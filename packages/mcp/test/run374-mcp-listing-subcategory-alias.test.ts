import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-subcategory-alias", () => {
  test("mcp-listing-subcategory-alias", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"about": "I like quiet weekends and long walks.", "listing": {"side": "offering", "category": "items", "mode": "paid_in_person", "title": "Bike for sale", "summary": "A sturdy city bike in good shape.", "priceCents": 1500, "subcategory": "items_general"}});
    const result = checkArgs("submit_profile", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.subCategory).toBe("items_general");
    expect("subcategory" in (input as Record<string, Record<string, unknown>>).listing).toBe(true);
    expect("subCategory" in (input as Record<string, Record<string, unknown>>).listing).toBe(false);
  });
});
