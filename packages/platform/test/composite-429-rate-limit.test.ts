import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import { looksLikeCaptchaOrBlock, type ExternalRecProvider } from "../src/external-recs/types.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

describe("composite 429 handling", () => {
  test("a transient 429 rate limit does not permanently kill the provider", async () => {
    const clock = new SimClock(START_MS);
    let fetchCalls = 0;
    const provider: ExternalRecProvider = {
      id: "meetup",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 3_600_000,
        staleWhileRevalidateMs: 6 * 3_600_000,
        providerLimitPerHour: 10_000,
        cityLimitPerHour: 5_000,
        burst: 50,
        maxConcurrency: 10,
        maxResponseBytes: 512 * 1024,
        timeoutMs: 5_000,
      },
      isConfigured: () => true,
      fetchCandidates: async (query, ctx) => {
        fetchCalls += 1;
        if (fetchCalls === 1) {
          return {
            ok: false, provider: "meetup", candidates: [], status: 429,
            retryAfterHeader: "60",
            captchaOrBlockDetected: looksLikeCaptchaOrBlock(429, "Too Many Requests"),
            errorReason: "meetup_http_429",
          };
        }
        return {
          ok: true, provider: "meetup", status: 200,
          candidates: [{
            id: "meetup-429-recovery-1", provider: "meetup", kind: "ExtPublicEvent",
            domain: "friendship", title: "Chess Social Club",
            summary: "Weekly chess gathering for neighbors.",
            url: "https://www.meetup.com/nyc/events/429-recovery/",
            venue: "Community Hall", startsAt: ctx.clock.now() + 3_600_000,
            priceCents: 0, tags: ["interest:chess"], ttlMs: 3_600_000,
          }],
        };
      },
    };
    const composite = new CompositeExternalRecProvider({ clock, providers: [provider], allowLiveNetwork: false });
    const q = { appId: "friends" as const, city: "nyc" as const, domain: "friendship" as const, kind: "ExtPublicEvent" as const, memberAge: 26, candidateTags: [] };
    const first = await composite.query(q);
    expect(first.items).toHaveLength(0);
    expect(fetchCalls).toBe(1);
    clock.advance(2 * 3_600_000);
    const second = await composite.query(q);
    expect(fetchCalls).toBe(2);
    expect(second.items.length).toBeGreaterThan(0);
  });
});
