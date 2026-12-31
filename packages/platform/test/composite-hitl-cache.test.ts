import { describe, expect, test } from "vitest";
import { SimClock, type ExternalRecProviderId } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import type { ExternalRecProvider } from "../src/external-recs/types.ts";

describe("composite cache and AMBER HITL approval", () => {
  test("items fetched under HITL approval are not served from cache to a query without approval", async () => {
    let calls = 0;
    const amberProvider: ExternalRecProvider = {
      id: "craigslist" as ExternalRecProviderId,
      supportedDomains: ["exchange"],
      supportedKinds: ["ExtClassifiedExchange"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_syndicated_feed",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 30,
        cityLimitPerHour: 10,
        burst: 2,
        maxConcurrency: 1,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async () => {
        calls += 1;
        return {
          ok: true,
          provider: "craigslist",
          status: 200,
          candidates: [
            {
              id: "amber-bike-1",
              provider: "craigslist",
              kind: "ExtClassifiedExchange",
              domain: "exchange",
              category: "items",
              title: "Commuter Bike $350",
              summary: "Clean bike in Brooklyn.",
              url: "https://newyork.craigslist.org/brk/bik/d/bike/778899.html",
              priceCents: 35_000,
            },
          ],
        };
      },
    };
    const composite = new CompositeExternalRecProvider({
      clock: new SimClock(Date.UTC(2026, 11, 16, 14, 0, 0)),
      providers: [amberProvider],
      allowLiveNetwork: true,
    });
    const base = {
      appId: "ntwrk",
      city: "nyc",
      domain: "exchange",
      kind: "ExtClassifiedExchange",
      category: "items_bikes",
      memberAge: 28,
      candidateTags: [],
    } as const;

    const approved = await composite.query({ ...base, hitlSyndicatedApproved: true });
    expect(approved.items).toHaveLength(1);
    expect(calls).toBe(1);

    // Same cache key fields, but no HITL approval: the AMBER gate is
    // fail-closed, so the cached syndicated item must not leak here.
    const unapproved = await composite.query({ ...base });
    expect(unapproved.items).toHaveLength(0);
    expect(unapproved.blockedReason).toBe("amber_hitl_approval_required");
    expect(calls).toBe(1);

    // The approved caller still gets its cached entry.
    const approvedAgain = await composite.query({ ...base, hitlSyndicatedApproved: true });
    expect(approvedAgain.items).toHaveLength(1);
    expect(approvedAgain.cacheHit).toBe(true);
    expect(calls).toBe(1);
  });
});
