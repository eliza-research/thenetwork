import { describe, expect, test } from "vitest";
import { MarketingAutopilotDaemon } from "../src/daemon.ts";

const TODAY = "2026-12-13";
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);

function makeStore() {
  const state = {
    failHydrate: true,
    persisted: new Map<string, unknown>([
      ["daemon:paused_queues", { "sf:peon": "queue_pressure_paused" }],
      ["daemon:emitted_followups", { "bd:deal-1": TODAY }],
      ["daemon:bandit_cadence", { "camp-1": { lastMs: NOW - 1000, obsTotal: 7 } }],
      ["daemon:last_reset_utc_day", { utcDay: TODAY }],
    ]),
  };
  const store = {
    getRuntimeState: (key: string) =>
      state.failHydrate
        ? Promise.reject(new Error("runtime state unavailable"))
        : Promise.resolve(state.persisted.get(key) ?? null),
    setRuntimeState: (key: string, value: unknown) => {
      state.persisted.set(key, value);
      return Promise.resolve();
    },
    resetDailyCounters: () => Promise.resolve(),
    sweepExpiredDeviceLeases: () => Promise.resolve(0),
    listCampaigns: () => Promise.resolve([]),
    listDevices: () => Promise.resolve([]),
    releaseDeviceLease: () => Promise.resolve({}),
  };
  return { state, store };
}

const pausedSignal = (city: string, appId: string) => ({
  appId,
  city,
  activeAdultBucket: 0,
  matchingEnabled: true,
  openReviewCount: 0,
  overdueReviewCount: 0,
  outboundWaitingCount: 0,
  lineRestricted: false,
  closedVenueCount: 0,
  queuePressurePaused: true,
});

describe("marketing daemon map-state hydration", () => {
  test("a failed hydration does not overwrite persisted paused queues with the boot-only map", async () => {
    const { state, store } = makeStore();
    let signals = [pausedSignal("nyc", "slop")];
    const daemon = new MarketingAutopilotDaemon({
      store: store as never,
      clock: { now: () => NOW },
      env: {},
      bridge: { getDemandAndPressure: () => Promise.resolve(signals) } as never,
    });

    await daemon.refreshQueueBackpressure();
    // The nyc pause is live in memory, but the persisted sf pause this
    // process never read must not be erased by the whole-map write.
    expect(daemon.isQueuePaused("nyc", "slop").paused).toBe(true);
    expect(state.persisted.get("daemon:paused_queues")).toEqual({
      "sf:peon": "queue_pressure_paused",
    });

    // Once hydration succeeds, the persisted pause joins the in-memory map
    // and the next change writes both.
    state.failHydrate = false;
    signals = [pausedSignal("nyc", "slop"), pausedSignal("la", "friends")];
    await daemon.refreshQueueBackpressure();
    expect(state.persisted.get("daemon:paused_queues")).toEqual({
      "sf:peon": "queue_pressure_paused",
      "nyc:slop": "queue_pressure_paused",
      "la:friends": "queue_pressure_paused",
    });
  });

  test("a failed hydration neither re-emits a follow-up nor rebalances, and does not overwrite persisted maps", async () => {
    const { state, store } = makeStore();
    const campaign = {
      id: "camp-1",
      slug: "camp-1",
      name: "Camp 1",
      city: "nyc",
      appId: "slop",
      riskDial: "balanced",
      monthlyBudgetCents: 100_000,
      spentCents: 0,
      reservedCents: 0,
      billingArmed: false,
      status: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const arm = {
      id: "arm-1",
      campaignId: "camp-1",
      armKey: "arm-1",
      label: "Arm 1",
      track: "bd",
      alpha: 2,
      beta: 2,
      weight: 1,
      spendCents: 0,
      signups: 1,
      stopEvents: 0,
      totalContacts: 10,
      status: "active",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const deal = {
      id: "deal-1",
      campaignId: "camp-1",
      city: "nyc",
      venueName: "Venue",
      vertical: "slop",
      contactEmail: null,
      stage: "pitched",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
    };
    const daemon = new MarketingAutopilotDaemon({
      store: {
        ...store,
        listCampaigns: () => Promise.resolve([campaign]),
        getCampaignStopStats: () =>
          Promise.resolve({ contactedHumans: 0, stoppedHumans: 0, stopRateBps: 0 }),
        listBanditArms: () => Promise.resolve([arm]),
        updateBanditArmsBatch: () => Promise.resolve([]),
        listBdDeals: () => Promise.resolve([deal]),
      } as never,
      clock: { now: () => NOW },
      env: {},
    });

    const report = await daemon.tickNow();
    // deal-1's follow-up was already emitted today and camp-1 rebalanced
    // a second ago, but neither persisted entry could be read. The tick
    // must fail closed instead of treating the unread maps as empty:
    // no duplicate follow-up, no off-cadence rebalance.
    expect(report.followUpsDue).toEqual([]);
    expect(report.campaignsProcessed[0]?.banditArmsRebalanced).toBe(0);
    expect(report.campaignsProcessed[0]?.queuePressurePaused).toBe(true);
    expect(report.campaignsProcessed[0]?.queuePressureReason).toBe(
      "runtime_state_unhydrated",
    );
    // And neither whole-map write may erase the persisted entries this
    // process never read.
    expect(state.persisted.get("daemon:emitted_followups")).toEqual({
      "bd:deal-1": TODAY,
    });
    expect(state.persisted.get("daemon:bandit_cadence")).toEqual({
      "camp-1": { lastMs: NOW - 1000, obsTotal: 7 },
    });

    // Once hydration succeeds the persisted entries are authoritative:
    // the follow-up stays deduped and the cadence still holds.
    state.failHydrate = false;
    const recovered = await daemon.tickNow();
    expect(recovered.followUpsDue).toEqual([]);
    expect(recovered.campaignsProcessed[0]?.banditArmsRebalanced).toBe(0);
    expect(recovered.campaignsProcessed[0]?.queuePressurePaused).toBe(false);
  });
});
