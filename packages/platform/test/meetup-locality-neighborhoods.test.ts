import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { MeetupEventsProvider } from "../src/external-recs/events.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function meetupEdge(id: string, title: string, venueCity: string) {
  return {
    node: {
      result: {
        id,
        title,
        description: "Sunday morning book discussion",
        eventUrl: `https://www.meetup.com/bay-books/events/${id}/`,
        dateTime: "2026-11-22T15:00:00Z",
        venue: { name: "Some Hall", city: venueCity },
      },
    },
  };
}

describe("Meetup venue locality matching", () => {
  test("keeps in-coverage East Bay satellite cities for an SF search, drops out-of-area cities", async () => {
    const provider = new MeetupEventsProvider();
    const res = await provider.fetchCandidates(
      { city: "sf", domain: "friendship", kind: "ExtPublicEvent", audienceCeiling: "AudienceAdult18", publicTags: [], limit: 10 },
      {
        clock: new SimClock(START_MS),
        allowLiveNetwork: true,
        timeoutMs: 5_000,
        maxResponseBytes: 1_000_000,
        userAgent: "TestAgent/1.0",
        env: { MEETUP_OAUTH_ACCESS_TOKEN: "tok-sf" },
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              data: {
                keywordSearch: {
                  edges: [
                    meetupEdge("sf1", "San Francisco Coffee & Reading Group", "San Francisco"),
                    meetupEdge("oak1", "Oakland Coffee & Reading Group", "Oakland"),
                    meetupEdge("berk1", "Berkeley Coffee & Reading Group", "Berkeley"),
                    meetupEdge("sj1", "San Jose Coffee & Reading Group", "San Jose"),
                    meetupEdge("bos1", "Boston Coffee & Reading Group", "Boston"),
                  ],
                },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.id)).toEqual([
      "meetup_sf_sf1",
      "meetup_sf_oak1",
      "meetup_sf_berk1",
    ]);
  });
});
