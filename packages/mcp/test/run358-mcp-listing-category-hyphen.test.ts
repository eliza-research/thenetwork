import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-category-hyphen", () => {
  test("mcp-listing-category-hyphen", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "community-adult", mode: "free", title: "Book club night", summary: "A friendly adult book club evening." } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
  });
});
