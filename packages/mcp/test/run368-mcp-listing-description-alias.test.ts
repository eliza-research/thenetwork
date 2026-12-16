import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-description-alias", () => {
  test("mcp-listing-description-alias", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", description: "A sturdy city bike in good shape.", priceCents: 1500 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.summary).toBe("A sturdy city bike in good shape.");
  });
});
