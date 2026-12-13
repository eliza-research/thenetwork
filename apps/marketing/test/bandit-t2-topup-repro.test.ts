import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { applyAttributionToBandit } from "../src/bandit.ts";
import { seedCityLaunch } from "../src/city-launch-engine.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const START_MS = Date.UTC(2026, 11, 13, 10, 0, 0);

describe("bandit T2 exposure top-up through the real recordAttributionEvent path", () => {
  test("verified signup with no prior exposures tops up exactly one exposure, no phantom beta failure", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const targetArm = seeded.banditArms.find((a) => a.track === "creator_video")!;
    expect(targetArm.totalContacts).toBe(0);
    expect(targetArm.signups).toBe(0);
    const seedAlpha = targetArm.alpha;
    const seedBeta = targetArm.beta;

    // Production path (server.ts /api/webhooks/network-attribution):
    // recordAttributionEvent pre-increments signups, then
    // applyAttributionToBandit runs with banditApplied === true.
    const attrEv = await store.recordAttributionEvent({
      campaignId: seeded.campaign.id,
      armId: targetArm.id,
      desireLane: targetArm.desireLane,
      qrBatchCode: null,
      eventKind: "signup_verified_adult",
      city: "nyc",
      appId: "slop",
      count: 1,
      dedupeKey: "repro-t2-topup-1",
      metadata: {},
    });
    expect(attrEv.replayed).toBe(false);
    expect(attrEv.banditApplied).toBe(true);

    const after = await applyAttributionToBandit(store, attrEv, clock);
    expect(after?.signups).toBe(1);
    // One signup can add at most one exposure (exposures >= signups invariant).
    expect(after?.totalContacts).toBe(1);
    // Alpha gains the one verified join; beta must not gain a failure for it.
    expect(after?.alpha).toBe(seedAlpha + 1);
    expect(after?.beta).toBe(seedBeta);
  });

  test("two verified signups with one prior exposure top up exactly one exposure", async () => {
    const clock = new SimClock(START_MS);
    const store = new MemoryMarketingStore({ clock });
    const seeded = await seedCityLaunch(store, "nyc");
    const targetArm = seeded.banditArms.find((a) => a.track === "creator_video")!;
    const seedAlpha = targetArm.alpha;
    const seedBeta = targetArm.beta;

    await applyAttributionToBandit(
      store,
      {
        id: "attr-exp-repro",
        campaignId: seeded.campaign.id,
        city: "nyc",
        appId: "slop",
        armId: targetArm.id,
        taskId: null,
        qrBatchCode: null,
        desireLane: targetArm.desireLane,
        eventKind: "outreach_sent",
        count: 1,
        metadata: {},
        createdAt: new Date(clock.now()).toISOString(),
      },
      clock,
    );

    const attrEv = await store.recordAttributionEvent({
      campaignId: seeded.campaign.id,
      armId: targetArm.id,
      desireLane: targetArm.desireLane,
      qrBatchCode: null,
      eventKind: "signup_verified_adult",
      city: "nyc",
      appId: "slop",
      count: 2,
      dedupeKey: "repro-t2-topup-2",
      metadata: {},
    });
    expect(attrEv.banditApplied).toBe(true);

    const after = await applyAttributionToBandit(store, attrEv, clock);
    expect(after?.signups).toBe(2);
    // 1 prior exposure + top-up of 1 (2 signups - 1 exposure) = 2 total.
    expect(after?.totalContacts).toBe(2);
    expect(after?.alpha).toBe(seedAlpha + 2);
    // seedBeta + 1 failure from the one prior exposure event (0 joins at the
    // time); the T2 top-up itself must add no further failure.
    expect(after?.beta).toBe(seedBeta + 1);
  });
});
