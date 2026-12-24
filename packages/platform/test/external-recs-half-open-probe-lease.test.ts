import { SimClock } from "@thenetwork/core";
import { expect, test } from "vitest";
import { CompositeExternalRecProvider, SimulatedExternalProvider, type ExternalRecProvider } from "../src/external-recs/index.ts";

test("a rate-limited recovery attempt leaves the next external recommendation probe available", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 6, 16));
  const sim = new SimulatedExternalProvider();
  let attempts = 0;
  const provider: ExternalRecProvider = {
    ...sim,
    pacing: { ...sim.pacing, providerLimitPerHour: 30, burst: 1, cacheTtlMs: 0 },
    isConfigured: () => true,
    fetchCandidates(query, context) {
      attempts++;
      if (attempts <= 3) {
        return Promise.resolve({ ok: false, provider: sim.id, status: 503, candidates: [] });
      }
      return sim.fetchCandidates(query, context);
    },
  };
  const composite = new CompositeExternalRecProvider({ clock, providers: [provider], allowLiveNetwork: false });
  const query = () => composite.query({
    appId: "friendship",
    city: "nyc",
    domain: "friendship",
    kind: "ExtPublicEvent",
    memberAge: 26,
    candidateTags: [],
  });
  const breaker = () => composite.getHealthSnapshots().simulated?.breaker;
  for (let i = 0; i < 3; i++) {
    await query();
    clock.advance(61_000);
  }
  expect(attempts).toBe(3);
  expect(breaker()?.state).toBe("open");
  const limited = await query();
  expect(limited.blockedReason).toBe("gcra_rate_limited");
  expect(attempts).toBe(3);
  expect(breaker()?.halfOpenProbeInFlight).toBe(false);
  clock.advance(57_000);
  expect((await query()).items.length).toBeGreaterThan(0);
  expect(attempts).toBe(4);
  expect(breaker()?.halfOpenSuccesses).toBe(1);
});
