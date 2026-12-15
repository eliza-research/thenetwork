import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-listing-price-string", () => {
  test("mcp-listing-price-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", listing: { side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike in good shape.", priceCents: "5000" } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
  });
});
