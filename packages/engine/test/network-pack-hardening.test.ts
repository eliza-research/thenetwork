import { describe, expect, it } from "vitest";
import { networkPack } from "../src/packs/network/index.ts";

describe("networkPack hardening", () => {
  it("fails closed in itemGate on missing members and non-array categoriesOptIn strings", () => {
    expect(networkPack.attention.itemGate!(null as never, { category: "romance" } as never)).toBe("romance_not_allowed");
    expect(
      networkPack.attention.itemGate!(
        { age: 25, categoriesOptIn: "romance" as unknown as string[] } as never,
        { category: "romance" } as never,
      ),
    ).toBe("romance_not_allowed");
    expect(
      networkPack.attention.itemGate!(
        { age: 25, categoriesOptIn: ["romance"] } as never,
        { category: "romance" } as never,
      ),
    ).toBeNull();
    expect(networkPack.attention.itemGate!(null as never, { category: "social" } as never)).toBeNull();
  });

  it("clamps non-finite scores in scoring helpers and deeply freezes pack metadata", () => {
    expect(networkPack.scoring.novelty!({ kind: "intro" } as never, Number.NaN)).toBe(0);
    expect(networkPack.scoring.socialRisk!({ category: "romance" } as never, Number.NaN)).toBeCloseTo(0.1);
    expect(Object.isFrozen(networkPack)).toBe(true);
    expect(Object.isFrozen(networkPack.eligibility)).toBe(true);
    expect(Object.isFrozen(networkPack.eligibility.accountTiers[0])).toBe(true);
    expect(Object.isFrozen(networkPack.consent.default)).toBe(true);
    expect(Object.isFrozen(networkPack.attention.noWarmMentionLanes)).toBe(true);
    expect(Object.isFrozen(networkPack.plans?.activities)).toBe(true);
    expect(Object.isFrozen(networkPack.plans?.activities?.[0])).toBe(true);
  });
});
