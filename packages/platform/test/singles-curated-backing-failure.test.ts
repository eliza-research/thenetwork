import { describe, expect, test } from "vitest";
import type { Clock, SanitizedExternalQuery } from "@thenetwork/core";
import {
  SinglesCuratedEventsProvider,
  type ExternalRecFetchContext,
  type ExternalRecProvider,
  type ExternalRecProviderResult,
} from "../src/external-recs/index.ts";

const clock: Clock = { now: () => Date.UTC(2026, 11, 22, 2, 58, 0) };
const ctx: ExternalRecFetchContext = {
  clock,
  env: { PLATFORM_ENV: "dev" },
  userAgent: "TheNetworkTest/1.0",
  timeoutMs: 5_000,
  maxResponseBytes: 256 * 1024,
  allowLiveNetwork: false,
  fetchImpl: async () => new Response("{}"),
};
const query: SanitizedExternalQuery = {
  city: "nyc",
  domain: "love",
  kind: "ExtLoveSingles",
  publicTags: [],
  audienceCeiling: "AudienceAdult18",
  limit: 5,
};

function backing(id: ExternalRecProvider["id"], result: ExternalRecProviderResult): ExternalRecProvider {
  return {
    id,
    supportedDomains: ["love", "friendship"],
    supportedKinds: ["ExtLoveSingles", "ExtPublicEvent"],
    allowsMinors: false,
    pacing: {
      complianceMode: "official_api_opt_in",
      cacheTtlMs: 3_600_000,
      staleWhileRevalidateMs: 7_200_000,
      providerLimitPerHour: 60,
      cityLimitPerHour: 15,
      burst: 2,
      maxConcurrency: 2,
      maxResponseBytes: 256 * 1024,
      timeoutMs: 5_000,
    },
    isConfigured: () => true,
    fetchCandidates: async () => result,
  };
}

const failure = (provider: ExternalRecProvider["id"]): ExternalRecProviderResult => ({
  ok: false,
  provider,
  candidates: [],
  status: 401,
  retryAfterHeader: "120",
  errorReason: `${provider}_http_401`,
});

describe("SinglesCuratedEventsProvider backing failures", () => {
  test("all backing providers failing is a provider failure, not an empty success", async () => {
    const provider = new SinglesCuratedEventsProvider({
      backingProviders: [backing("meetup", failure("meetup")), backing("luma", failure("luma"))],
    });
    const res = await provider.fetchCandidates(query, ctx);
    expect(res.ok).toBe(false);
    expect(res.provider).toBe("singles_curated");
    expect(res.status).toBe(401);
    expect(res.errorReason).toBe("meetup_http_401");
    expect(res.retryAfterHeader).toBe("120");
    expect(res.candidates).toEqual([]);
  });

  test("one backing provider succeeding empty keeps the empty success", async () => {
    const provider = new SinglesCuratedEventsProvider({
      backingProviders: [
        backing("meetup", failure("meetup")),
        backing("luma", { ok: true, provider: "luma", candidates: [], status: 200 }),
      ],
    });
    const res = await provider.fetchCandidates(query, ctx);
    expect(res.ok).toBe(true);
    expect(res.candidates).toEqual([]);
  });

  test("usable singles candidates survive another backing provider failing", async () => {
    const provider = new SinglesCuratedEventsProvider({
      backingProviders: [
        backing("meetup", failure("meetup")),
        backing("luma", {
          ok: true,
          provider: "luma",
          status: 200,
          candidates: [{
            id: "luma:singles-1",
            provider: "luma",
            kind: "ExtPublicEvent",
            domain: "friendship",
            title: "Williamsburg Singles Mixer",
            summary: "Curated singles night",
            url: "https://lu.ma/wburg-singles",
            tags: ["singles"],
            vettedAllAges: false,
          }],
        }),
      ],
    });
    const res = await provider.fetchCandidates(query, ctx);
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.provider).toBe("singles_curated");
  });
});
