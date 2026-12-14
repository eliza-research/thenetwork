import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { visibleCandidates } from "../src/apps/slop/baselines.ts";
import type { VisibleProfile } from "../src/apps/slop/visible.ts";
import type { MatcherContext } from "../src/apps/slop/world.ts";
import { datingStatementOf } from "@thenetwork/engine/src/packs/slop/profile.ts";

const profile = (id: string, matchGender: "man" | "woman", seeks: ("man" | "woman")[]) => ({
  id: id as MemberId,
  name: id,
  age: 30,
  matchable: true,
  paused: false,
  homeZip: "10003",
  homeCity: "nyc",
  matchGender,
  seeks,
  dating: datingStatementOf({ is: matchGender, seeks, shownTo: [] }),
  values: {},
  dealbreakers: [],
  interests: [],
  shareableInterests: [],
  activities: [],
  usuallyFree: [],
  safetySignals: [],
  visiting: [],
}) as unknown as VisibleProfile;

const ctx = { snapshot: { now: 0, safetyHolds: [], edges: [], interactions: [] } } as unknown as MatcherContext;

describe("visibleCandidates pool", () => {
  test("the same candidate twice in the pool is listed once", () => {
    const a = profile("a", "man", ["woman"]);
    const b = profile("b", "woman", ["man"]);
    const cands = visibleCandidates(ctx, a, [b, b]);
    expect(cands.map(c => c.b.id)).toEqual(["b"]);
  });

  test("distinct candidates both list", () => {
    const a = profile("a", "man", ["woman"]);
    const cands = visibleCandidates(ctx, a, [profile("b", "woman", ["man"]), profile("c", "woman", ["man"])]);
    expect(cands.map(c => c.b.id).sort()).toEqual(["b", "c"]);
  });
});
