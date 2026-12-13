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
      domains: ["friendship"],
      kinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: {
        providerLimitPerHour: 30,
        cityLimitPerHour: 10_000,
        burst: 2,
        maxConcurrency: 2,
        cacheTtlMs: 0,
        
        complianceClass: "public_open_data",
      },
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
              title: "Probe event", summary: "Probe event summary",
              url: "https://www.meetup.com/probe-event",
              venue: "Central Park",
              startsAt: clock.now() + 3_600_000,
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

    // Three server errors, spaced past the AIMD backoff, open the breaker.
    await query();
    clock.advance(61_000);
    await query();
    clock.advance(61_000);
    await query();
    expect(fetchCalls).toBe(3);
    expect(composite.getHealthSnapshots()[0]?.breaker.state).toBe("open");

    // The breaker is half-open, but GCRA pacing still blocks dispatch. This
    // call must not lease (and strand) the single half-open probe.
    clock.advance(61_000);
    const paced = await query();
    expect(fetchCalls).toBe(3);
    expect(paced.items).toHaveLength(0);

    // Pacing clears while a stranded lease would still be live: the probe
    // must dispatch now and close the breaker on success.
    clock.advance(57_000);
    const probe = await query();
    expect(fetchCalls).toBe(4);
    expect(probe.items).toHaveLength(1);
    expect(composite.getHealthSnapshots()[0]?.breaker.state).toBe("closed");
  });
});
