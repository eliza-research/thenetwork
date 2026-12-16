import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-neighbourhood-key", () => {
  test("mcp-listing-neighbourhood-key", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "housing", mode: "free", title: "Sunny apartment", summary: "A sunny apartment near the park.", neighbourhood: "Astoria" } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.neighborhood).toBe("Astoria");
    const bothArgs = { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "housing", mode: "free", title: "Sunny apartment", summary: "A sunny apartment near the park.", neighborhood: "Astoria", neighbourhood: "Astoria" } };
    const both = checkArgs("submit_profile", bothArgs, ["ntwrk"], host);
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.profileExtras?.listingDraft?.neighborhood).toBe("Astoria");
    expect(bothArgs.listing.neighbourhood).toBe("Astoria");
  });
});
