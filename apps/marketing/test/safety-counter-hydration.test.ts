import { describe, expect, test } from "vitest";
import { MarketingAnalyticsRuntime } from "../src/analytics-bridge.ts";

function stubStore(state: { fail: boolean; rollupCalls: number; persisted: unknown[] }) {
  return {
    clock: { now: () => 1_700_000_000_000 },
    getSql: () => null,
    getAnalyticsRollup: async () => {
      state.rollupCalls += 1;
      if (state.fail) throw new Error("rollup unavailable");
      return { metrics: { canaryLeaks: 5 } };
    },
    getRuntimeState: async () => {
      if (state.fail) throw new Error("runtime unavailable");
      return { canaryLeaks: 5 };
    },
    upsertAnalyticsRollup: async (_key: string, value: unknown) => { state.persisted.push(value); },
    setRuntimeState: async (_key: string, value: unknown) => { state.persisted.push(value); },
  };
}

describe("safety counter hydration", () => {
  test("a failed hydration does not overwrite stored counters and retries", async () => {
    const state = { fail: true, rollupCalls: 0, persisted: [] as unknown[] };
    const bridge = new MarketingAnalyticsRuntime({ store: stubStore(state) as never, clock: { now: () => 1_700_000_000_000 } as never });
    bridge.recordSafetyEvent("canary_leak");
    expect((await bridge.getSafetyCounters()).canaryLeaks).toBe(1);
    expect(state.persisted).toEqual([]);
    state.fail = false;
    expect((await bridge.getSafetyCounters()).canaryLeaks).toBe(6);
    expect(JSON.stringify(state.persisted)).toContain('"canaryLeaks":6');
  });

  test("concurrent hydration shares one in-flight read", async () => {
    const state = { fail: false, rollupCalls: 0, persisted: [] as unknown[] };
    const bridge = new MarketingAnalyticsRuntime({ store: stubStore(state) as never, clock: { now: () => 1_700_000_000_000 } as never });
    const [a, b] = await Promise.all([bridge.getSafetyCounters(), bridge.getSafetyCounters()]);
    expect(a.canaryLeaks).toBe(5);
    expect(b.canaryLeaks).toBe(5);
    expect(state.rollupCalls).toBe(1);
  });
});
