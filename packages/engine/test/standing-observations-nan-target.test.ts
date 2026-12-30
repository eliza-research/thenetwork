import { describe, expect, test } from "vitest";
import { standingObservations } from "../src/match/standing.ts";
import type { MemberStandingRow } from "../src/types.ts";

describe("standingObservations with a non-finite target", () => {
  test("a NaN target mints no NaN standing and pushes no update row", () => {
    const updates: MemberStandingRow[] = [];
    const world = { input: { memberStanding: [] }, now: Date.UTC(2026, 0, 5), pack: { id: "ntwrk" } };
    const observe = standingObservations(world as never, updates);
    const member = { memberId: "m1", lane: "friendship", side: "a" } as never;
    expect(observe(member, Number.NaN)).toBe(0);
    expect(updates).toEqual([]);
  });

  test("a finite target still observes as before", () => {
    const updates: MemberStandingRow[] = [];
    const world = { input: { memberStanding: [] }, now: Date.UTC(2026, 0, 5), pack: { id: "ntwrk" } };
    const observe = standingObservations(world as never, updates);
    const member = { memberId: "m1", lane: "friendship", side: "a" } as never;
    expect(observe(member, 10)).toBe(10);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.value).toBe(10);
  });
});
