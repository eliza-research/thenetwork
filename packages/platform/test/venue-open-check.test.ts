import { describe, expect, it } from "vitest";
import { CompositeVenueProvider } from "../src/venue-provider.ts";

const venue = {
  id: "venue-1",
  provider: "google",
  providerVenueId: "place-1",
  name: "Cafe",
  status: "active",
};

function providerWith(status: string) {
  const pool = { query: async () => ({ rows: [] }) };
  const provider = {
    name: "google",
    verifyVenue: async () => ({ status, providerVenueId: "place-1" }),
  };
  return new CompositeVenueProvider({ pool, providers: [provider] } as never);
}

describe("venue open-check with no stored row", () => {
  it("keeps a provider-operational venue recommendable", async () => {
    const result = await providerWith("operational").verifyVenueOpenBeforeRecommend(venue as never);
    expect(result.ok).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("refuses a closed venue with its reason", async () => {
    const result = await providerWith("closed").verifyVenueOpenBeforeRecommend(venue as never);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("closed");
  });
});
