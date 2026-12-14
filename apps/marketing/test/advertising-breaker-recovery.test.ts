import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { AdAdapterRegistry } from "../src/adapters/ads.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";

test.each([200, 503])("settles a half-open advertising probe after HTTP %i", async status => {
  const clock = new SimClock(Date.UTC(2026, 11, 7));
  const env = { NODE_ENV: "test" };
  const compliance = new MarketingComplianceRuntime({ clock, env });
  const breaker = compliance.getBreaker("ads:meta_ads");
  for (let i = 0; i < 5; i++) breaker.recordDelivery({ ok: false, status: 503 });
  expect(breaker.snapshot().state).toBe("open");
  clock.advance(60_000);
  await using server = createServer((_request, response) => {
    response.writeHead(status).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback port");
  const ads = new AdAdapterRegistry({
    clock,
    env,
    compliance,
    endpointOverrides: { meta_ads: `http://127.0.0.1:${address.port}` },
  });
  const pause = () => ads.setCampaignStatus({ platform: "meta_ads", externalCampaignId: "sample", status: "PAUSED" });
  expect(await pause()).toMatchObject({ mode: "mock_http", status });
  expect(breaker.snapshot()).toMatchObject({
    halfOpenProbeInFlight: false,
    state: status === 200 ? "half_open" : "open",
    halfOpenSuccesses: status === 200 ? 1 : 0,
  });
  if (status === 200) {
    for (let i = 0; i < 2; i++) {
      clock.advance(2_000);
      expect((await pause()).ok).toBe(true);
    }
    expect(breaker.snapshot().state).toBe("closed");
  }
});

test("releases an unused probe when the local rate budget refuses dispatch", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 7));
  const env = { NODE_ENV: "test" };
  const compliance = new MarketingComplianceRuntime({ clock, env });
  const breaker = compliance.getBreaker("ads:meta_ads");
  for (let i = 0; i < 5; i++) breaker.recordDelivery({ ok: false, status: 503 });
  clock.advance(60_000);
  for (let i = 0; i < 20; i++) compliance.checkRateBudget({ provider: "ads:meta_ads" });
  const ads = new AdAdapterRegistry({
    clock,
    env,
    compliance,
    endpointOverrides: { meta_ads: "http://127.0.0.1:1" },
  });
  const pause = await ads.setCampaignStatus({ platform: "meta_ads", externalCampaignId: "sample", status: "PAUSED" });
  expect(pause).toMatchObject({ mode: "rate_limited", status: 429 });
  expect(breaker.snapshot()).toMatchObject({ state: "half_open", halfOpenProbeInFlight: false, halfOpenSuccesses: 0 });
  expect(breaker.canDispatch().allowed).toBe(true);
});
