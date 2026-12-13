import { describe, expect, test } from "vitest";
import { MarketingAutopilotDaemon } from "../src/daemon.ts";

const TODAY = "2026-12-13";
const YESTERDAY = "2026-12-12";

function makeDaemon(state: { failHydrate: boolean; persistedReset?: string }) {
  const persisted: Array<[string, { utcDay?: string }]> = [];
  const resets: string[] = [];
  const store = {
    getRuntimeState: (key: string) => {
      if (state.failHydrate) return Promise.reject(new Error("runtime state unavailable"));
      return Promise.resolve(key.includes("reset") && state.persistedReset ? { utcDay: state.persistedReset } : undefined);
    },
    setRuntimeState: (key: string, value: { utcDay?: string }) => {
      persisted.push([key, value]); return Promise.resolve();
    },
    resetDailyCounters: () => {
      resets.push("reset"); return Promise.resolve();
    },
  };
  const daemon = new MarketingAutopilotDaemon({
    store: store as never,
    clock: { now: () => Date.UTC(2026, 11, 13, 12, 0, 0) },
    env: {},
  });
  (daemon as unknown as { autopilot: { tick: () => Promise<void> } }).autopilot = {
    tick: () => Promise.resolve(),
  };
  return { daemon, persisted, resets };
}

describe("marketing daemon daily reset hydration", () => {
  test("a failed hydration does not initialise today over a persisted earlier day", async () => {
    const state = { failHydrate: true, persistedReset: YESTERDAY };
    const { daemon, persisted, resets } = makeDaemon(state);
    await daemon.tickNow();
    expect(resets).toEqual([]);
    expect(persisted.map(([, value]) => value.utcDay)).not.toContain(TODAY);
    state.failHydrate = false;
    await daemon.tickNow();
    expect(resets).toEqual(["reset"]);
    expect(persisted.map(([, value]) => value.utcDay)).toContain(TODAY);
  });

  test("a known-empty hydration initialises today without a reset", async () => {
    const { daemon, persisted, resets } = makeDaemon({ failHydrate: false });
    await daemon.tickNow();
    expect(resets).toEqual([]);
    expect(persisted.map(([, value]) => value.utcDay)).toContain(TODAY);
  });

  test("a persisted today neither resets nor re-initialises", async () => {
    const { daemon, persisted, resets } = makeDaemon({
      failHydrate: false,
      persistedReset: TODAY,
    });
    await daemon.tickNow();
    expect(resets).toEqual([]);
    expect(persisted).toEqual([]);
  });
});
