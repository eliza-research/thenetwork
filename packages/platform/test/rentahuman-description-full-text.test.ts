import { describe, expect, test } from "vitest";
import type { Clock, SanitizedExternalQuery } from "@thenetwork/core";
import {
  RentAHumanBountiesProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 13, 0, 0);
const fixedClock: Clock = { now: () => NOW };

describe("RentAHumanBountiesProvider full description parsing", () => {
  test("parses budget and tags stated past the 220-char summary snippet", async () => {
    const provider = new RentAHumanBountiesProvider();
    const pitch =
      "We are looking for a reliable person to help at our place this weekend. " +
      "The work is straightforward, tools are provided on site, and we will walk " +
      "through everything together before starting so there are no surprises. " +
      "Please bring a good attitude and be ready to start in the morning. ";
    const description =
      pitch +
      "The job is furniture assembly for a wardrobe and shelves. Budget: $300 - $500 for the day.";
    expect(pitch.length).toBeGreaterThan(220);

    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: "bounties-1",
          result: {
            bounties: [
              {
                id: "bnty-99",
                title: "Weekend helper needed",
                description,
                location: "New York, NY",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const query: SanitizedExternalQuery = {
      city: "nyc",
      domain: "business",
      kind: "ExtJobOrGig",
      audienceCeiling: "AudienceAdult18",
      publicTags: [],
      limit: 6,
    };
    const ctx: ExternalRecFetchContext = {
      clock: fixedClock,
      env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" },
      userAgent: "TheNetworkTest/1.0",
      timeoutMs: 5_000,
      maxResponseBytes: 256 * 1024,
      allowLiveNetwork: false,
      fetchImpl: fetchMock,
    };

    const res = await provider.fetchCandidates(query, ctx);
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    const c = res.candidates[0]!;
    expect(c.priceCents).toBe(40_000);
    expect(c.tags).toContain("service_type:furniture_assembly");
    expect(c.summary.length).toBeLessThanOrEqual(220);
  });
});
