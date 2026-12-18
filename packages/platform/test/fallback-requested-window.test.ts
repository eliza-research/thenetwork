import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import {
  CompositeExternalRecProvider,
  SimulatedExternalProvider,
} from "../src/external-recs/index.ts";
import { ExternalFallbackOrchestrator } from "../../network/service/fallback.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function makeOrchestrator(clock: SimClock) {
  return new ExternalFallbackOrchestrator({
    clock,
    provider: new CompositeExternalRecProvider({
      clock,
      providers: [new SimulatedExternalProvider()],
      allowLiveNetwork: false,
    }),
  });
}

function makeOrchestratorWithUndated(clock: SimClock) {
  return new ExternalFallbackOrchestrator({
    clock,
    provider: new CompositeExternalRecProvider({
      clock,
      providers: [
        new SimulatedExternalProvider({
          extraCandidates: [
            {
              id: "sim-undated-evergreen",
              provider: "simulated",
              kind: "ExtPublicMunicipalEvent",
              domain: "friendship",
              title: "Evergreen Community Listing",
              summary: "A standing listing with no start date.",
              url: "https://data.cityofnewyork.us/events/undated-evergreen",
              vettedAllAges: true,
            },
          ],
        }),
      ],
      allowLiveNetwork: false,
    }),
  });
}

describe("ExternalFallbackOrchestrator requestedWindow", () => {
  test("returns no recs when nothing starts inside the requested window", async () => {
    const clock = new SimClock(START_MS);
    const fallback = makeOrchestrator(clock);
    // Simulated provider items start +24h..+60h from now; ask for a window a week out.
    const res = await fallback.fetchRecommendations(null, {
      appId: "friends",
      memberId: "m-window-far" as never,
      memberAge: 30,
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicMunicipalEvent",
      candidateTags: [],
      requestedWindow: { from: START_MS + 7 * DAY, to: START_MS + 8 * DAY },
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 3,
    });
    expect(res.triggered).toBe(true);
    expect(res.recs).toEqual([]);
    expect(res.body).toBeUndefined();
  });

  test("still returns recs that start inside the requested window", async () => {
    const clock = new SimClock(START_MS);
    const fallback = makeOrchestrator(clock);
    const res = await fallback.fetchRecommendations(null, {
      appId: "friends",
      memberId: "m-window-near" as never,
      memberAge: 30,
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicMunicipalEvent",
      candidateTags: [],
      requestedWindow: { from: START_MS + 12 * HOUR, to: START_MS + 72 * HOUR },
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 3,
    });
    expect(res.triggered).toBe(true);
    expect(res.recs.length).toBeGreaterThan(0);
    for (const rec of res.recs) {
      expect(rec.startsAt).toBeDefined();
      expect(rec.startsAt!).toBeGreaterThanOrEqual(START_MS + 12 * HOUR);
      expect(rec.startsAt!).toBeLessThanOrEqual(START_MS + 72 * HOUR);
    }
  });

  test("undated listings do not count as inside a requested window", async () => {
    const clock = new SimClock(START_MS);
    const fallback = makeOrchestratorWithUndated(clock);
    // Dated simulated items start +24h..+60h; the extra listing has no
    // startsAt at all. A window a week out contains none of them, so the
    // undated listing must not leak through as "in window".
    const res = await fallback.fetchRecommendations(null, {
      appId: "friends",
      memberId: "m-window-undated" as never,
      memberAge: 30,
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicMunicipalEvent",
      candidateTags: [],
      requestedWindow: { from: START_MS + 7 * DAY, to: START_MS + 8 * DAY },
      inNetworkCount: 0,
      hoursWaited: 48,
      memberRequested: true,
      limit: 3,
    });
    expect(res.triggered).toBe(true);
    expect(res.recs).toEqual([]);
    expect(res.body).toBeUndefined();
  });
});
