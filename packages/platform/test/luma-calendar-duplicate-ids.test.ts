import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { LumaEventsProvider, type ExternalRecFetchFn } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const liveEntries = {
  entries: [
    {
      event: {
        api_id: "evt-live-1",
        name: "Rooftop Board Games",
        url: "https://lu.ma/rooftop-board-games",
        start_at: "2026-11-20T23:00:00Z",
        geo_address_info: { city: "New York", full_address: "Williamsburg, New York" },
      },
    },
  ],
};

async function fetchWithCalendarIds(calendarIds: string) {
  const fetched: string[] = [];
  const fetchImpl: ExternalRecFetchFn = async (input) => {
    const url = String(input);
    fetched.push(url);
    if (url.includes("cal-live")) return jsonResponse(liveEntries);
    return jsonResponse({ entries: [] });
  };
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
      clock: new SimClock(START_MS),
      allowLiveNetwork: true,
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      userAgent: "TestAgent/1.0",
      env: { LUMA_API_KEY: "l-key", LUMA_CALENDAR_IDS: calendarIds },
      fetchImpl,
    },
  );
  return { res, fetched };
}

describe("Luma owned calendar ids", () => {
  test("a repeated calendar id does not crowd out a later configured calendar", async () => {
    const { res, fetched } = await fetchWithCalendarIds("cal-a,cal-a,cal-a,cal-a,cal-live");
    expect(fetched.filter((url) => url.includes("cal-a")).length).toBe(1);
    expect(res.candidates.map((c) => c.url)).toEqual(["https://lu.ma/rooftop-board-games"]);
  });

  test("four distinct calendars are still each read once", async () => {
    const { res, fetched } = await fetchWithCalendarIds("cal-a,cal-b,cal-c,cal-live");
    expect(fetched.length).toBe(4);
    expect(res.candidates.map((c) => c.url)).toEqual(["https://lu.ma/rooftop-board-games"]);
  });
});
