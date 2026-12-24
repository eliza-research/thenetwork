import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import type { ExternalRecProvider } from "../src/external-recs/types.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("composite external recs bind candidates to the queried domain", () => {
  test("a candidate from another domain is rejected even when its kind matches", async () => {
    const provider: ExternalRecProvider = {
      id: "meetup",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 7_200_000,
        providerLimitPerHour: 100,
        cityLimitPerHour: 50,
        burst: 5,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      fetchCandidates: async () => ({
        ok: true,
        provider: "meetup",
        status: 200,
        candidates: [
          {
            id: "friendship-reading-club",
            provider: "meetup",
            kind: "ExtPublicEvent",
            domain: "friendship",
            title: "Weekend Reading Club",
            summary: "Quiet Sunday reading session with neighbors.",
            url: "https://www.meetup.com/nyc-books/events/101/",
            venue: "Central Library",
            startsAt: START_MS + 3_600_000,
            priceCents: 0,
            tags: ["books"],
          },
          {
            id: "love-singles-social",
            provider: "meetup",
            kind: "ExtPublicEvent",
            domain: "love",
            title: "Singles Social Evening",
            summary: "A singles social for meeting a date.",
            url: "https://www.meetup.com/nyc-singles/events/202/",
            venue: "Central Library",
            startsAt: START_MS + 7_200_000,
            priceCents: 0,
            tags: ["singles"],
          },
        ],
      }),
    };
    const composite = new CompositeExternalRecProvider({
      clock: new SimClock(START_MS),
      providers: [provider],
      allowLiveNetwork: true,
    });
    const result = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
    });
    expect(result.items.map(item => item.id)).toEqual(["friendship-reading-club"]);
    expect(result.items.every(item => item.domain === "friendship")).toBe(true);
    expect(result.rejectedCount).toBeGreaterThanOrEqual(1);
  });
});
