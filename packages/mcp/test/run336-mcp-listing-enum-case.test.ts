import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-listing-enum-case", () => {
  test("mcp-listing-enum-case", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "Offering", category: "Housing", mode: "Free", title: "Sunny room", summary: "A sunny room near the park.", priceCents: 0 } }, ["ntwrk"], host);
    expect(result.ok).toBe(true); if (result.ok) expect(result.profileExtras?.listingDraft).toMatchObject({ side: "offering", category: "housing", mode: "free" });
  });
});
