import { SimClock } from "@thenetwork/core";
import { expect, test } from "vitest";
import {
  CompositeExternalRecProvider,
  type ExternalRecProvider,
} from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);
const HOUR = 3_600_000;

function eventCandidate(id: string, title: string, startsAt: number) {
  return {
    id,
    provider: "meetup" as const,
    kind: "ExtPublicEvent" as const,
    domain: "friendship" as const,
    title,
    summary: `${title} gathering for neighbors who enjoy meeting new people nearby.`,
    url: `https://www.meetup.com/nyc-pool/events/${id}/`,
    venue: "Community Hall",
    startsAt,
    priceCents: 0,
    tags: ["meetup"],
  };
}

function makeComposite(clock: SimClock, getCandidates: () => ReturnType<typeof eventCandidate>[]) {
  let fetchCount = 0;
  const provider: ExternalRecProvider = {
    id: "meetup",
    supportedDomains: ["friendship"],
    supportedKinds: ["ExtPublicEvent"],
    allowsMinors: false,
    pacing: {
      complianceMode: "public_open_data",
      cacheTtlMs: 6 * HOUR,
      staleWhileRevalidateMs: 12 * HOUR,
      providerLimitPerHour: 100,
      cityLimitPerHour: 50,
      burst: 5,
      maxConcurrency: 2,
      maxResponseBytes: 64_000,
      timeoutMs: 3_000,
    },
    isConfigured: () => true,
    fetchCandidates: async () => {
      fetchCount += 1;
      return { ok: true, provider: "meetup", status: 200, candidates: getCandidates() };
    },
  };
  const composite = new CompositeExternalRecProvider({
    clock,
    providers: [provider],
    allowLiveNetwork: true,
  });
  const query = () =>
    composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 26,
      candidateTags: [],
      limit: 5,
    });
  return { query, fetches: () => fetchCount };
}

test("a fresh cache whose events have all started is refetched instead of serving empty", async () => {
  const clock = new SimClock(START_MS);
  let candidates = [eventCandidate("soon-1", "Chess Social", START_MS + HOUR)];
  const { query, fetches } = makeComposite(clock, () => candidates);

  const warm = await query();
  expect(warm.items.map((i) => i.id)).toEqual(["soon-1"]);
  expect(fetches()).toBe(1);

  // The only cached event starts; the 6h cache TTL is still fresh, but the
  // provider now has a later event. Members must not get an empty result
  // for the remaining TTL.
  clock.advance(2 * HOUR);
  candidates = [eventCandidate("later-1", "Pottery Workshop", START_MS + 32 * HOUR)];
  const afterStart = await query();
  expect(fetches()).toBe(2);
  expect(afterStart.cacheHit).toBe(false);
  expect(afterStart.items.map((i) => i.id)).toEqual(["later-1"]);
});

test("a fresh cache with a still-upcoming event keeps serving from cache", async () => {
  const clock = new SimClock(START_MS);
  const candidates = [
    eventCandidate("soon-2", "Chess Social", START_MS + HOUR),
    eventCandidate("later-2", "Astronomy Night", START_MS + 30 * HOUR),
  ];
  const { query, fetches } = makeComposite(clock, () => candidates);

  const warm = await query();
  expect(warm.items).toHaveLength(2);

  clock.advance(2 * HOUR);
  const afterStart = await query();
  expect(fetches()).toBe(1);
  expect(afterStart.cacheHit).toBe(true);
  expect(afterStart.items.map((i) => i.id)).toEqual(["later-2"]);
});


test("an empty fetch does not poison the cache for the next query", async () => {
  const clock = new SimClock(START_MS);
  let candidates: ReturnType<typeof eventCandidate>[] = [];
  const { query, fetches } = makeComposite(clock, () => candidates);

  const empty = await query();
  expect(empty.items).toEqual([]);
  expect(fetches()).toBe(1);

  candidates = [eventCandidate("later-3", "Pottery Workshop", START_MS + 30 * HOUR)];
  const next = await query();
  expect(fetches()).toBe(2);
  expect(next.items.map((i) => i.id)).toEqual(["later-3"]);
});
