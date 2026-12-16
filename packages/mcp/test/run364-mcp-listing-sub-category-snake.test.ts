import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-sub-category-snake", () => {
  test("mcp-listing-sub-category-snake", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", sub_category: "items_general", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike in good shape.", priceCents: 1500 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.subCategory).toBe("items_general");
  });
});
