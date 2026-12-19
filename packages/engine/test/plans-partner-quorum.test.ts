import { describe, expect, test } from "vitest";
import { resolvePlans } from "../src/config.ts";

// A partner plan seats exactly two members and books only on both yeses
// (plans.ts partnerPlanFor: "partner plan, quorum 2 ... booked only on both
// yeses"). resolvePlans already pins size.partner to 2 and validates the
// group quorum against the group size, but left quorum.partner unchecked:
// 1 (or 0) books a one-to-one plan on the first yes alone, before the
// partner is asked; 3, Infinity or NaN can never book, because two yeses
// never reach the quorum (NaN also never satisfies unmetPlanQuorum, so the
// probe only ends at its deadline).
describe("resolvePlans partner quorum", () => {
  test("rejects a partner quorum that is not the partner size", () => {
    expect(() => resolvePlans({ quorum: { partner: 1 } })).toThrow(/quorum\.partner/);
    expect(() => resolvePlans({ quorum: { partner: 0 } })).toThrow(/quorum\.partner/);
    expect(() => resolvePlans({ quorum: { partner: 3 } })).toThrow(/quorum\.partner/);
    expect(() => resolvePlans({ quorum: { partner: -1 } })).toThrow(/quorum\.partner/);
  });

  test("rejects a non-integer or non-finite partner quorum", () => {
    expect(() => resolvePlans({ quorum: { partner: NaN } })).toThrow(/quorum\.partner/);
    expect(() => resolvePlans({ quorum: { partner: Infinity } })).toThrow(/quorum\.partner/);
    expect(() => resolvePlans({ quorum: { partner: 1.5 } })).toThrow(/quorum\.partner/);
  });

  test("accepts the shipped partner quorum and keeps the sibling checks", () => {
    expect(resolvePlans({}).quorum).toEqual({ group: 3, partner: 2 });
    expect(resolvePlans({ quorum: { partner: 2 } }).quorum.partner).toBe(2);
    expect(() => resolvePlans({ quorum: { group: 7 } })).toThrow(/quorum\.group/);
    expect(() => resolvePlans({ size: { partner: 3 } })).toThrow(/size\.partner/);
  });
});
