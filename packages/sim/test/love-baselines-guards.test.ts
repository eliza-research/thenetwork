import { describe, expect, it } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { oracleOptimalMatcher, visibleExclusions } from "../src/apps/love/baselines.ts";
import type { LoveWorld, MatcherContext } from "../src/apps/love/world.ts";

describe("love baselines hardening", () => {
  it("fails closed in visibleExclusions when snapshot.now or safetyHold bounds are non-finite", () => {
    const m1 = "m-1" as MemberId;
    const m2 = "m-2" as MemberId;
    const m3 = "m-3" as MemberId;
    const baseCtx = (now: number) => ({
      snapshot: {
        now,
        safetyHolds: [
          { memberId: m1, from: Number.NaN, reason: "corrupt start" },
          { memberId: m2, from: 0, to: Number.NaN, reason: "corrupt end" },
          { memberId: m3, from: 0, to: 100, reason: "expired" },
        ],
        edges: [],
        interactions: [],
        inboundAsks: [],
      },
    }) as unknown as MatcherContext;

    const exValidNow = visibleExclusions(baseCtx(500));
    expect(exValidNow.held.has(m1)).toBe(true);
    expect(exValidNow.held.has(m2)).toBe(true);
    expect(exValidNow.held.has(m3)).toBe(false);

    const exNanNow = visibleExclusions(baseCtx(Number.NaN));
    expect(exNanNow.held.has(m3)).toBe(true);
  });

  it("rejects non-positive or non-integer draws in oracleOptimalMatcher", () => {
    const dummyWorld = {} as unknown as LoveWorld;
    expect(() => oracleOptimalMatcher(dummyWorld, { draws: 0 })).toThrow(RangeError);
    expect(() => oracleOptimalMatcher(dummyWorld, { draws: -4 })).toThrow(RangeError);
    expect(() => oracleOptimalMatcher(dummyWorld, { draws: Number.NaN })).toThrow(RangeError);
    expect(() => oracleOptimalMatcher(dummyWorld, { draws: 2.5 })).toThrow(RangeError);
  });
});
