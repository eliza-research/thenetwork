import { describe, expect, test } from "vitest";
import { screenExternalRecommendation, SimClock } from "@thenetwork/core";
import { LumaEventsProvider } from "../src/external-recs/events.ts";
import type { ExternalRecFetchFn } from "../src/external-recs/types.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function fetchOne(geo: Record<string, unknown>) {
  const fetchImpl: ExternalRecFetchFn = async () =>
    jsonResponse({
      entries: [
        {
          event: {
            api_id: "evt-venue-1",
            name: "Rooftop Board Games",
            description: "Casual board games night",
            url: "https://lu.ma/rooftop-board-games",
            start_at: "2026-11-20T23:00:00Z",
            geo_address_info: geo,
          },
        },
      ],
    });
  const clock = new SimClock(START_MS);
  const res = await new LumaEventsProvider().fetchCandidates(
    {
      city: "nyc" as const,
      domain: "friendship" as const,
      kind: "ExtPublicEvent" as const,
      publicTags: [],
      audienceCeiling: "AudienceAdult18" as const,
      limit: 5,
    },
    {
      clock,
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
      env: { LUMA_API_KEY: "l-key", LUMA_CALENDAR_IDS: "cal-live" },
      fetchImpl,
    },
  );
  expect(res.ok).toBe(true);
  expect(res.candidates).toHaveLength(1);
  return { candidate: res.candidates[0]!, clock };
}

describe("Luma owned-calendar venue label", () => {
  test("a street address in full_address is not the venue and does not sink the event", async () => {
    const { candidate, clock } = await fetchOne({
      city: "New York",
      full_address: "123 Bedford Ave, Brooklyn, New York, NY 11211",
    });
    expect(candidate.venue).toBe("Brooklyn");
    expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
  });

  test("a suffix-less street address does not leak verbatim as the venue", async () => {
    const { candidate, clock } = await fetchOne({
      city: "New York",
      full_address: "801 Broadway, New York, NY 10003",
    });
    expect(candidate.venue).not.toContain("801");
    expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
  });

  test("a hyphen or slash house-number range is not the venue", async () => {
    for (const full_address of [
      "123-125 Bedford Ave, Brooklyn, NY 11211",
      "123/125 Bedford Ave, Brooklyn, NY 11211",
    ]) {
      const { candidate, clock } = await fetchOne({ city: "New York", full_address });
      expect(candidate.venue).toBe("Brooklyn");
      expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
    }
  });

  test("a street segment ending in its house number is not the venue", async () => {
    const { candidate, clock } = await fetchOne({
      city: "New York",
      full_address: "Bedford Ave 123, Brooklyn, NY 11211",
    });
    expect(candidate.venue).toBe("Brooklyn");
    expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
  });

  test("a suite, unit, floor, or bare-number segment is not the venue", async () => {
    for (const segment of ["Suite 400", "Ste 400", "Unit 4B", "Apt 4B", "#400", "4th Floor", "Floor 4", "400"]) {
      const { candidate, clock } = await fetchOne({
        city: "New York",
        full_address: `123 Bedford Ave, ${segment}, Brooklyn, NY 11211`,
      });
      expect(candidate.venue).toBe("Brooklyn");
      expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
    }
  });

  test("a venue-name full_address keeps its label", async () => {
    const { candidate } = await fetchOne({
      city: "New York",
      full_address: "Bedford Clay Studio, New York, NY",
    });
    expect(candidate.venue).toBe("Bedford Clay Studio");
  });

  test("a venue name starting with a number keeps its label", async () => {
    for (const venue of ["5 Points Gallery", "3 Legged Dog Theater", "2 Beans Cafe"]) {
      const { candidate, clock } = await fetchOne({
        city: "New York",
        full_address: `${venue}, Brooklyn, NY 11211`,
      });
      expect(candidate.venue).toBe(venue);
      expect(screenExternalRecommendation(candidate, "nyc", clock).ok).toBe(true);
    }
    const { candidate } = await fetchOne({
      city: "New York",
      full_address: "5 Points Ave, Brooklyn, NY 11211",
    });
    expect(candidate.venue).toBe("Brooklyn");
  });

  test("an empty full_address falls through to city_state", async () => {
    const { candidate } = await fetchOne({
      city: "New York",
      full_address: "",
      city_state: "New York, NY",
    });
    expect(candidate.venue).toBe("New York, NY");
  });
});
