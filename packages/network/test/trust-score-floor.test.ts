import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { Trust } from "../src/trust.ts";

const a = "a" as MemberId;

describe("trust score floor", () => {
  test("a correction larger than the score stops at zero and records what applied", () => {
    const trust = new Trust();
    trust.add(a, 1_000, "staff_hold", 2);
    trust.add(a, 2_000, "decay", -5);
    expect(trust.get(a).score).toBe(0);
    expect(trust.get(a).events.map(e => e.points)).toEqual([2, -2]);
    expect(trust.level(a)).toBe("ok");
  });

  test("the next signal counts from zero, not from below it", () => {
    const trust = new Trust();
    trust.add(a, 1_000, "decay", -1);
    expect(trust.get(a).score).toBe(0);
    trust.add(a, 2_000, "staff_hold", 3);
    expect(trust.get(a).score).toBe(3);
    expect(trust.level(a)).toBe("watch");
  });

  test("an ordinary decay inside the score is unchanged", () => {
    const trust = new Trust();
    trust.add(a, 1_000, "staff_hold", 3);
    trust.add(a, 2_000, "decay", -1);
    expect(trust.get(a).score).toBe(2);
    expect(trust.get(a).events.map(e => e.points)).toEqual([3, -1]);
  });
});
