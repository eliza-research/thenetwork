import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider, MeetupEventsProvider } from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);

function fetchWith(body: unknown, headers: Record<string, string> = {}) {
  return async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", ...headers },
    });
}

const query = {
  city: "nyc",
  domain: "friendship",
  kind: "ExtPublicEvent",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 5,
} as const;

function ctx(fetchImpl: ReturnType<typeof fetchWith>) {
  return {
    clock: new SimClock(START_MS),
    allowLiveNetwork: false,
    timeoutMs: 5_000,
    maxResponseBytes: 2 * 1024 * 1024,
    userAgent: "TestAgent/1.0",
    env: { MEETUP_OAUTH_ACCESS_TOKEN: "test-token" },
    fetchImpl,
  };
}

describe("Meetup GraphQL errors in a 200 response", () => {
  test("an errors-only response (e.g. expired OAuth token) is a provider failure, not an empty success", async () => {
    const res = await new MeetupEventsProvider().fetchCandidates(
      query,
      ctx(fetchWith(
        { errors: [{ message: "OAuth token expired" }], data: null },
        { "retry-after": "120" },
      )),
    );
    expect(res.ok).toBe(false);
    expect(res.candidates).toEqual([]);
    expect(res.errorReason).toBe("meetup_graphql_error");
    expect(res.retryAfterHeader).toBe("120");
  });

  test("partial data with errors still returns the usable events", async () => {
    const res = await new MeetupEventsProvider().fetchCandidates(
      query,
      ctx(fetchWith({
        errors: [{ message: "one field degraded" }],
        data: {
          keywordSearch: {
            edges: [{
              node: {
                result: {
                  id: "m1",
                  title: "NYC Coffee & Reading Group",
                  description: "Sunday morning book discussion",
                  eventUrl: "https://www.meetup.com/nyc-books/events/m1/",
                  dateTime: "2026-11-22T15:00:00Z",
                  venue: { name: "Some Hall", city: "New York" },
                },
              },
            }],
          },
        },
      })),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
  });

  test("an empty result set without errors stays an empty success", async () => {
    const res = await new MeetupEventsProvider().fetchCandidates(
      query,
      ctx(fetchWith({ data: { keywordSearch: { edges: [] } } })),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toEqual([]);
  });
});

describe("Meetup GraphQL errors-only 200 pacing in the composite", () => {
  test("without Retry-After, a second query at the same instant is paced instead of refetching", async () => {
    let fetches = 0;
    const composite = new CompositeExternalRecProvider({
      clock: new SimClock(START_MS),
      providers: [new MeetupEventsProvider()],
      allowLiveNetwork: true,
      env: { MEETUP_OAUTH_ACCESS_TOKEN: "test-token" },
      fetchImpl: async () => {
        fetches += 1;
        return new Response(JSON.stringify({ errors: [{ message: "OAuth token expired" }], data: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const opts = {
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 28,
      candidateTags: [],
    } as const;
    const first = await composite.query(opts);
    expect(first.blockedReason).toBe("meetup_graphql_error");
    const second = await composite.query(opts);
    expect(second.blockedReason).toBe("aimd_backoff");
    expect(fetches).toBe(1);
  });
});
