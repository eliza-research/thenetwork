import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import {
  CompositeExternalRecProvider,
  type ExternalRecProvider,
} from "../src/external-recs/index.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);

describe("external recs half-open probe lease", () => {
  test("a pacing-blocked call does not strand the half-open probe lease", async () => {
    const clock = new SimClock(START_MS);
    let fetchCalls = 0;
    const provider: ExternalRecProvider = {
      id: "meetup",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 0,
        staleWhileRevalidateMs: 0,
        providerLimitPerHour: 36,
        cityLimitPerHour: 10_000,
        burst: 1,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      async fetchCandidates() {
        fetchCalls += 1;
        if (fetchCalls <= 3) {
          return {
            ok: false,
            provider: "meetup",
            status: 503,
            candidates: [],
            errorReason: "http_503",
          };
        }
        return {
          ok: true,
          provider: "meetup",
          status: 200,
          candidates: [
            {
              id: "probe-1",
              provider: "meetup",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "Probe event",
              summary: "Weekly probe gathering for neighbors.",
              url: "https://www.meetup.com/nyc/events/probe-1/",
              venue: "Central Park",
              startsAt: clock.now() + 3_600_000,
              priceCents: 0,
              tags: ["meetup"],
            },
          ],
        };
      },
    };
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [provider],
      allowLiveNetwork: true,
    });
    const query = () =>
      composite.query({
        appId: "friends",
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicEvent",
        memberAge: 26,
        candidateTags: [],
        limit: 5,
      });

    await query();
    clock.advance(61_000);
    await query();
    clock.advance(61_000);
    await query();
    expect(fetchCalls).toBe(3);
    expect(composite.getHealthSnapshots()["meetup"]?.breaker.state).toBe("open");

    clock.advance(61_000);
    const paced = await query();
    expect(fetchCalls).toBe(3);
    expect(paced.items).toHaveLength(0);

    clock.advance(17_000);
    const probe = await query();
    expect(fetchCalls).toBe(4);
    expect(probe.items).toHaveLength(1);
    expect(composite.getHealthSnapshots()["meetup"]?.breaker.state).toBe("half_open");
  });

  test("a call refused by the open breaker does not use up GCRA quota", async () => {
    const clock = new SimClock(START_MS);
    let fetchCalls = 0;
    const provider: ExternalRecProvider = {
      id: "meetup",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        complianceMode: "public_open_data",
        cacheTtlMs: 0,
        staleWhileRevalidateMs: 0,
        providerLimitPerHour: 120,
        cityLimitPerHour: 10_000,
        burst: 0,
        maxConcurrency: 2,
        maxResponseBytes: 64_000,
        timeoutMs: 3_000,
      },
      isConfigured: () => true,
      async fetchCandidates() {
        fetchCalls += 1;
        if (fetchCalls <= 3) {
          return {
            ok: false,
            provider: "meetup",
            status: 503,
            candidates: [],
            errorReason: "http_503",
          };
        }
        return {
          ok: true,
          provider: "meetup",
          status: 200,
          candidates: [
            {
              id: "probe-1",
              provider: "meetup",
              kind: "ExtPublicEvent",
              domain: "friendship",
              title: "Probe event",
              summary: "Weekly probe gathering for neighbors.",
              url: "https://www.meetup.com/nyc/events/probe-1/",
              venue: "Central Park",
              startsAt: clock.now() + 3_600_000,
              priceCents: 0,
              tags: ["meetup"],
            },
          ],
        };
      },
    };
    const composite = new CompositeExternalRecProvider({
      clock,
      providers: [provider],
      allowLiveNetwork: true,
    });
    const query = () =>
      composite.query({
        appId: "friends",
        city: "nyc",
        domain: "friendship",
        kind: "ExtPublicEvent",
        memberAge: 26,
        candidateTags: [],
        limit: 5,
      });

    await query();
    clock.advance(61_000);
    await query();
    clock.advance(61_000);
    await query();
    expect(fetchCalls).toBe(3);
    expect(composite.getHealthSnapshots()["meetup"]?.breaker.state).toBe("open");

    clock.advance(38_000);
    const refused = await query();
    expect(fetchCalls).toBe(3);
    expect(refused.items).toHaveLength(0);

    clock.advance(23_000);
    const probe = await query();
    expect(fetchCalls).toBe(4);
    expect(probe.items).toHaveLength(1);
  });
});
