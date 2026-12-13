import { expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { MarketingAutopilotDaemon } from "../src/daemon.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const resetKey = "daemon:last_reset_utc_day";

class TransientReadFailureStore extends MemoryMarketingStore {
  failReads = true;
  override getRuntimeState<T = Record<string, unknown>>(key: string): Promise<T | null> {
    return this.failReads ? Promise.reject(new Error("runtime state unavailable")) : super.getRuntimeState<T>(key);
  }
}

test("daily reset retries hydration before replacing yesterday's checkpoint", async () => {
  const clock = new SimClock(Date.UTC(2026, 11, 13, 12));
  const store = new TransientReadFailureStore({ clock });
  const daemon = new MarketingAutopilotDaemon({ store, clock, env: {} });
  try {
    await store.setRuntimeState(resetKey, { utcDay: "2026-12-12" });
    expect((await daemon.tickNow()).dailyResetExecuted).toBe(false);
    store.failReads = false;
    expect(await store.getRuntimeState(resetKey)).toEqual({ utcDay: "2026-12-12" });
    expect((await daemon.tickNow()).dailyResetExecuted).toBe(true);
    expect(await store.getRuntimeState(resetKey)).toEqual({ utcDay: "2026-12-13" });
    expect((await daemon.tickNow()).dailyResetExecuted).toBe(false);
  } finally {
    await store.close();
  }
});
