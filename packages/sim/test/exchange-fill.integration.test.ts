import { expect, test } from "vitest";
import { runExchangeWorld } from "../src/apps/exchange/world.ts";

test("removing bike offers reduces Exchange fills without shrinking eligible demand", async () => {
  const options = { city: "nyc", startMs: Date.UTC(2026, 9, 5, 13, 30), days: 14 } as const;
  const baseline = await runExchangeWorld(7, options);
  const missing = await runExchangeWorld(7, { ...options, absentSupply: "items_general" });
  expect(baseline.eligibleRequests).toBeGreaterThan(0);
  expect(missing.eligibleRequests).toBe(baseline.eligibleRequests);
  expect(missing.acceptedRequests).toBeLessThan(baseline.acceptedRequests);
  expect(baseline.acceptedRequests).toBeLessThanOrEqual(baseline.eligibleRequests);
});
