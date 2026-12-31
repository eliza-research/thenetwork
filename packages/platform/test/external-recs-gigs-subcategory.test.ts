import { describe, expect, test } from "vitest";
import { LocalExchangeDeepLinkProvider } from "../src/external-recs/local-exchange.ts";

const ctx = {
  clock: { now: () => Date.UTC(2026, 11, 17, 12, 0, 0) },
  allowLiveNetwork: false,
  timeoutMs: 3000,
  maxResponseBytes: 64_000,
  userAgent: "test",
  env: {},
};

describe("local-exchange gig subcategories", () => {
  test.each([
    ["gigs_creative", "crg"],
    ["gigs_computer", "cpg"],
    ["gigs_event", "evg"],
  ])("%s links to gig listings, not items for sale", async (category, code) => {
    const result = await new LocalExchangeDeepLinkProvider().fetchCandidates(
      {
        city: "nyc",
        domain: "exchange",
        kind: "ExtClassifiedExchange",
        publicTags: ["gig_type:design"],
        category,
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      ctx as never,
    );
    expect(result.ok).toBe(true);
    expect(result.candidates.map((c) => c.url)).toContain(
      `https://newyork.craigslist.org/search/${code}?query=design`,
    );
    expect(result.candidates.some((c) => c.url.includes("facebook.com/marketplace"))).toBe(false);
    expect(result.candidates.some((c) => c.url.includes("offerup.com"))).toBe(false);
    expect(result.candidates[0]!.tags).toContain("gig_type:design");
  });

  test("plain gigs still links to the general gig listings", async () => {
    const result = await new LocalExchangeDeepLinkProvider().fetchCandidates(
      {
        city: "nyc",
        domain: "exchange",
        kind: "ExtClassifiedExchange",
        publicTags: [],
        category: "gigs",
        audienceCeiling: "AudienceAdult18",
        limit: 5,
      },
      ctx as never,
    );
    expect(result.candidates.map((c) => c.url)).toContain("https://newyork.craigslist.org/search/ggg");
  });
});
