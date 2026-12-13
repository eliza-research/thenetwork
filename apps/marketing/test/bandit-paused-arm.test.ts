import { describe, expect, test } from "vitest";
import { toAllocatorBanditArm } from "../src/bandit.ts";

type Arm = Parameters<typeof toAllocatorBanditArm>[0];
type Campaign = Parameters<typeof toAllocatorBanditArm>[1];

const campaign = {
  city: "nyc",
  appId: "peon",
  monthlyBudgetCents: 100_000,
  spentCents: 0,
  reservedCents: 0,
} satisfies Campaign;

function arm(status: Arm["status"]): Arm {
  return {
    id: "arm-1",
    campaignId: "campaign-1",
    armKey: "organic-a",
    label: "Organic A",
    track: "organic_play",
    alpha: 1,
    beta: 1,
    spendCents: 0,
    signups: 0,
    stopEvents: 0,
    totalContacts: 0,
    updatedAt: "2026-12-13T00:00:00.000Z",
    weight: 0.5,
    status,
    targetCpaCents: 1_000,
  };
}

describe("toAllocatorBanditArm paused arms", () => {
  test("a paused arm is excluded from allocation", () => {
    const allocated = toAllocatorBanditArm(arm("paused"), campaign);
    expect(allocated.allocatedShareBps).toBe(0);
    expect(allocated.allocatedCents).toBe(0);
  });

  test("a killed arm is excluded from allocation", () => {
    const allocated = toAllocatorBanditArm(arm("killed"), campaign);
    expect(allocated.allocatedShareBps).toBe(0);
    expect(allocated.allocatedCents).toBe(0);
  });

  test("an active arm keeps its weighted allocation", () => {
    const allocated = toAllocatorBanditArm(arm("active"), campaign);
    expect(allocated.allocatedShareBps).toBe(5_000);
    expect(allocated.allocatedCents).toBe(50_000);
  });
});
