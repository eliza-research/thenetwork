import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-listing-subcategory-case", () => {
  test("mcp-listing-subcategory-case", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "housing", subCategory: "Housing_Apt", mode: "free", title: "Sunny room", summary: "A sunny room near the park.", priceCents: 0 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true); if (result.ok) expect(result.profileExtras?.listingDraft).toMatchObject({ subCategory: "housing_apt" });
  });
});
