import { describe, expect, test } from "vitest";
import type { Clock } from "@thenetwork/core";
import {
  RentAHumanBountiesProvider,
  UpworkGigProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function ctx(fetchImpl: ExternalRecFetchContext["fetchImpl"]): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" },
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 256 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  };
}

function exchangeQuery(category: string) {
  return {
    city: "nyc",
    domain: "exchange",
    kind: "ExtClassifiedExchange",
    category,
    audienceCeiling: "AudienceAdult18",
    publicTags: [],
    limit: 5,
  } as const;
}

describe("gig providers respect the exchange category", () => {
  test("Upwork and RentAHuman return no gigs for a housing or items exchange query, without fetching", async () => {
    let fetches = 0;
    const fetchImpl = async () => {
      fetches += 1;
      return Response.json({
        jobs: [{ id: "j1", title: "React Contract", description: "React work", budgetCents: 90_000 }],
        bounties: [{ id: "b1", title: "Pickup Flyers", location: "NYC", budgetCents: 15_000 }],
      });
    };
    for (const category of ["housing", "items", "rentals"]) {
      const upwork = await new UpworkGigProvider().fetchCandidates(exchangeQuery(category), ctx(fetchImpl));
      expect(upwork.ok).toBe(true);
      expect(upwork.candidates).toEqual([]);
      const rah = await new RentAHumanBountiesProvider().fetchCandidates(exchangeQuery(category), ctx(fetchImpl));
      expect(rah.ok).toBe(true);
      expect(rah.candidates).toEqual([]);
    }
    expect(fetches).toBe(0);
  });

  test("gigs and services exchange queries still return candidates", async () => {
    const fetchImpl = async () =>
      Response.json({
        jobs: [{ id: "j1", title: "React Contract", description: "React work", budgetCents: 90_000 }],
        bounties: [{ id: "b1", title: "Pickup Flyers", location: "NYC", budgetCents: 15_000 }],
      });
    for (const category of ["gigs", "services"]) {
      const upwork = await new UpworkGigProvider().fetchCandidates(exchangeQuery(category), ctx(fetchImpl));
      expect(upwork.candidates).toHaveLength(1);
      const rah = await new RentAHumanBountiesProvider().fetchCandidates(exchangeQuery(category), ctx(fetchImpl));
      expect(rah.candidates).toHaveLength(1);
    }
  });
});
