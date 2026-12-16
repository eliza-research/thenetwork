import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-area-alias", () => {
  test("mcp-listing-area-alias", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike in good shape.", area: "Astoria", priceCents: 1500 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.neighborhood).toBe("Astoria");
  });
});
