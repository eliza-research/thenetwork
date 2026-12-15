import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-listing-paid-zero-price", () => {
  test("mcp-listing-paid-zero-price", () => {
    const host = defaultApps().ntwrk;
    const listing = (extra: Record<string, unknown>) => checkArgs("submit_profile", { about: "hello there, I like climbing and coffee", listing: { side: "offering", category: "items", mode: "paid_in_person", title: "Bike for sale", summary: "A sturdy city bike", ...extra } }, ["ntwrk"], host);
    expect(listing({ priceCents: 0 }).ok).toBe(false);
    expect(listing({}).ok).toBe(false);
    expect(listing({ priceCents: 5000 }).ok).toBe(true);
  });
});
