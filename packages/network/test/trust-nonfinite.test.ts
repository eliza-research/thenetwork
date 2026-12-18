import { describe, expect, test } from "vitest";
import { DAY, type MemberId } from "@thenetwork/core";
import { Trust } from "../src/trust.ts";

const a = "a" as MemberId;
const b = "b" as MemberId;

describe("trust signals with corrupt figures", () => {
  test("a NaN-points signal does not poison the score", () => {
    const trust = new Trust();
    trust.add(a, 1_000, "staff_hold", Number.NaN);
    trust.add(a, Number.NaN, "staff_hold", 3);
    expect(trust.get(a).score).toBe(0);
    expect(trust.get(a).events).toHaveLength(0);
    trust.add(a, 1_000, "staff_hold", 3);
    expect(trust.get(a).score).toBe(3);
    expect(trust.level(a)).toBe("watch");
  });

  test("a NaN decay clock does not stop later decay", () => {
    const trust = new Trust();
    trust.add(a, 0, "staff_hold", 3);
    trust.decay(Number.NaN);
    trust.decay(14 * DAY);
    expect(trust.get(a).score).toBe(2);
  });

  test("a member cannot report themselves, and a NaN-stamped block counts for nothing", () => {
    const trust = new Trust();
    trust.add(a, 0, "staff_hold", 1);
    expect(trust.report(a, a, 1_000, { met: true })).toBe(0);
    expect(trust.get(a).score).toBe(1);
    expect(trust.report(a, b, 1_000, { met: true })).toBe(3);
    trust.block(b, Number.NaN, { target: a });
    expect(trust.get(b).blocksMade).toHaveLength(0);
  });

  test("a restored non-finite score or stamp is dropped, not kept", () => {
    const trust = new Trust();
    trust.importState([{ id: a, score: Number.NaN, level: "watch", events: [], reportsFrom: [], blocksMade: [Number.NaN, 5], lastDecay: Number.NaN }]);
    expect(trust.get(a).score).toBe(0);
    expect(trust.get(a).blocksMade).toEqual([5]);
    expect(trust.get(a).lastDecay).toBeUndefined();
  });
});
