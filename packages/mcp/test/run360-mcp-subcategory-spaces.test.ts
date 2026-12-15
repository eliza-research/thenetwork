import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-subcategory-spaces", () => {
  test("mcp-subcategory-spaces", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "housing", subCategory: "housing apt", mode: "free", title: "Sunny apartment", summary: "A sunny apartment near the park." } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.listingDraft?.subCategory).toBe("housing_apt");
  });
});
