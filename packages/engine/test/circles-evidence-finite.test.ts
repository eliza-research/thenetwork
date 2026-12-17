import { describe, expect, test } from "vitest";
import { circleEvidence, mfhgCoalitionNsw } from "../src/match/circles.ts";
import type { MatchProfile } from "../src/match/profile.ts";

const prof = (id: string, standing: number) =>
  ({ id, memberId: id, ordinal: standing, standing, uncertainty: 1 }) as unknown as MatchProfile;
const A = prof("a", 1), B = prof("b", 2);

describe("circleEvidence / mfhgCoalitionNsw member and value hygiene", () => {
  test("a duplicated profile is one member, with no self-pair", () => {
    const ev = circleEvidence([A, A, B], () => 10);
    expect(ev.size).toBe(2);
    expect(ev.pairCount).toBe(1);
    expect(ev.pairValueTotal).toBe(10);
  });

  test("non-finite pair values are ignored and an empty group is zero evidence", () => {
    const ev = circleEvidence([A, B], () => NaN);
    expect(ev.pairCount).toBe(0);
    expect(ev.lowestPairValue).toBe(0);
    expect(Number.isFinite(ev.pairValueTotal)).toBe(true);
    expect(circleEvidence([], () => 1).size).toBe(0);
  });

  test("coalition NSW stays finite for NaN/Infinity values and duplicate members", () => {
    expect(Number.isFinite(mfhgCoalitionNsw([A, B], () => NaN))).toBe(true);
    expect(Number.isFinite(mfhgCoalitionNsw([A, B], () => Infinity))).toBe(true);
    expect(mfhgCoalitionNsw([A, A], () => 10)).toBe(0);
  });
});
