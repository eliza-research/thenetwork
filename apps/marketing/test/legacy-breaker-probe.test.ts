import { expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const MARKETING_HASH_KEY = "marketing-hash-key-legacy-breaker-32bytes";

test("recovers an abandoned probe saved before grant timestamps existed", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 7));
  const runtime = new MarketingComplianceRuntime({ clock, env: { NODE_ENV: "test" } });
  const store = new MemoryMarketingStore({ clock, hashKey: MARKETING_HASH_KEY });
  const breaker = runtime.getBreaker("resend");
  for (let i = 0; i < 5; i++) breaker.recordDelivery({ ok: false, status: 503 });
  expect(breaker.snapshot().state).toBe("open");
  clock.advance(60_000);
  expect(breaker.canDispatch()).toMatchObject({ allowed: true, state: "half_open" });
  await runtime.persistBreakers(store);
  const saved = await store.getRuntimeState<Record<string, Record<string, unknown>>>(
    "compliance:breakers",
  );
  delete saved!.resend.halfOpenProbeGrantedAtMs;
  await store.setRuntimeState("compliance:breakers", saved);

  const restarted = new MarketingComplianceRuntime({ clock, env: { NODE_ENV: "test" } });
  expect((await restarted.hydrateFromStore(store)).breakersRestored).toBe(1);
  clock.advance(600_000);
  expect(restarted.getBreaker("resend").canDispatch()).toMatchObject({
    allowed: true,
    state: "half_open",
  });
});
