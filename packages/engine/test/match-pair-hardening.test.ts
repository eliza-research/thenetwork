// spec/pairValue.md, "Story: Value both members get from a match"
import { describe, expect, test } from "vitest";
import { noPairValue, pairValueScale } from "../../core/src/generated/pairValue.ts";
import { gatePair, masksAdmit, pairArithmetic, pairValueOf } from "../src/match/pair.ts";
import type { EntityId, MatchProfile, TagSet } from "../src/match/profile.ts";
import type { World } from "../src/world.ts";

function eid(raw: string): EntityId {
  return raw as EntityId;
}

function profile(overrides: Partial<MatchProfile> = {}): MatchProfile {
  return {
    id: overrides.id ?? eid("entity-a"),
    memberId: overrides.memberId ?? "member-a",
    ordinal: overrides.ordinal ?? 0,
    lane: overrides.lane ?? "Friend",
    side: overrides.side ?? "Peer",
    market: overrides.market ?? "nyc",
    standing: overrides.standing ?? 500,
    uncertainty: overrides.uncertainty ?? 0,
    capacity: overrides.capacity ?? 2,
    offers: overrides.offers ?? [1, 2],
    seeks: overrides.seeks ?? [1, 2],
    interests: overrides.interests ?? [1, 2],
    traits: overrides.traits ?? [],
    ...(overrides.segment ? { segment: overrides.segment } : {}),
    ...(overrides.masks !== undefined ? { masks: overrides.masks } : {}),
    ...(overrides.packClass !== undefined ? { packClass: overrides.packClass } : {}),
  };
}

describe("match/pair hardening", () => {
  test("masksAdmit rejects sparse mask arrays and non-integer mask entries while preserving undefined wildcard", () => {
    const sparse = new Array(1) as Array<{ own: number; accepts: number }>;
    const validMask = [{ own: 0b01, accepts: 0b10 }];
    const nonIntMask = [{ own: Number.NaN, accepts: 0b10 }];
    expect(masksAdmit(profile({ masks: sparse }), profile({ id: eid("b"), memberId: "b", masks: validMask }))).toBe(false);
    expect(masksAdmit(profile({ masks: validMask }), profile({ id: eid("b"), memberId: "b", masks: sparse }))).toBe(false);
    expect(masksAdmit(profile({ masks: nonIntMask }), profile({ id: eid("b"), memberId: "b", masks: validMask }))).toBe(false);
    expect(masksAdmit(profile({ masks: validMask }), profile({ id: eid("b"), memberId: "b" }))).toBe(true);
    expect(masksAdmit(profile(), profile({ id: eid("b"), memberId: "b", masks: validMask }))).toBe(true);
    expect(masksAdmit(profile(), profile({ id: eid("b"), memberId: "b" }))).toBe(true);
    expect(
      masksAdmit(
        profile({ masks: [{ own: 0b01, accepts: 0b10 }] }),
        profile({ id: eid("b"), memberId: "b", masks: [{ own: 0b10, accepts: 0b01 }] }),
      ),
    ).toBe(true);
  });

  test("pairArithmetic refuses mismatched lanes instead of scoring b under a.lane weights", () => {
    const a = profile({ id: eid("a"), memberId: "a", lane: "Friend", side: "Peer" });
    const b = profile({ id: eid("b"), memberId: "b", lane: "Love", side: "Peer" });
    expect(pairArithmetic(a, b, [], undefined, undefined)).toBe(noPairValue);
  });

  test("gatePair rejects fractional and out-of-range (> pairValueScale) arithmetic scores", () => {
    const w = {} as World;
    const a = profile({ id: eid("a"), memberId: "a" });
    const b = profile({ id: eid("b"), memberId: "b" });
    for (const arithmetic of [0.5, pairValueScale + 1, 99_999, -0.1]) {
      const check = gatePair(w, a, b, arithmetic);
      expect(check.refusal).toBe("below_floor");
      expect(check.value).toBe(noPairValue);
    }
  });

  test("pairValueOf gates eligibility before invoking packValue on ineligible pairs", () => {
    let packValueCalls = 0;
    const w = {
      pack: {
        id: "friendship",
        vectors: {
          packValue: () => {
            packValueCalls += 1;
            throw new Error("packValue must not be called for ineligible pairs");
          },
        },
      },
    } as unknown as World;
    const a = profile({ id: eid("a"), memberId: "same-member", lane: "Friend" });
    const b = profile({ id: eid("b"), memberId: "same-member", lane: "Friend" });
    expect(pairValueOf(w, a, b)).toBe(noPairValue);
    expect(packValueCalls).toBe(0);
  });
});
