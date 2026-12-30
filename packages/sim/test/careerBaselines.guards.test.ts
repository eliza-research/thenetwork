import { describe, expect, it } from "vitest";
import { Rng, type MemberId } from "@thenetwork/core";
import { greedyPopular, oracleMatcher } from "../src/apps/career/baselines.ts";
import { buildCareerSnapshot } from "../src/apps/career/snapshot.ts";
import { createCareerWorld } from "../src/apps/career/world.ts";

describe("career baselines guards", () => {
  it("enforces active safety hold windows, fail-closed non-finite holds, and order-independent pair deduplication in oracleMatcher", () => {
    const world = createCareerWorld({
      seed: 11,
      perCity: 25,
      jobsPerCity: 15,
      cities: ["nyc"],
      weeks: 2,
    });
    const baseSnap = buildCareerSnapshot(world.pop, world.state);
    const matcher = oracleMatcher(world);

    const baselineIntros = matcher.propose({
      week: 0,
      snapshot: baseSnap,
      rng: new Rng(11),
      seed: 11,
      assessed: new Set(),
      markets: [],
    }) as { cand: MemberId; job: MemberId }[];
    expect(baselineIntros.length).toBeGreaterThan(0);
    const target = baselineIntros[0]!;

    // Reversed [job, cand] interaction must deduplicate the pair.
    const snapReversed = {
      ...baseSnap,
      interactions: [
        ...baseSnap.interactions,
        {
          id: "rev-1",
          kind: "intro" as const,
          participants: [target.job, target.cand],
          category: "professional" as const,
          at: baseSnap.now - 1000,
          outcome: "declined" as const,
        },
      ],
    };
    const afterReversed = matcher.propose({
      week: 0,
      snapshot: snapReversed,
      rng: new Rng(11),
      seed: 11,
      assessed: new Set(),
      markets: [],
    }) as { cand: MemberId; job: MemberId }[];
    expect(afterReversed.some(x => x.cand === target.cand && x.job === target.job)).toBe(false);

    // Expired hold must NOT block target.cand; non-finite hold MUST fail closed.
    const snapExpired = {
      ...baseSnap,
      safetyHolds: [
        { memberId: target.cand, from: baseSnap.now - 20_000, to: baseSnap.now - 1_000, reason: "old" },
      ],
    };
    const afterExpired = matcher.propose({
      week: 0,
      snapshot: snapExpired,
      rng: new Rng(11),
      seed: 11,
      assessed: new Set(),
      markets: [],
    }) as { cand: MemberId; job: MemberId }[];
    expect(afterExpired.some(x => x.cand === target.cand)).toBe(true);

    const snapNaN = {
      ...baseSnap,
      safetyHolds: [
        { memberId: target.cand, from: Number.NaN, to: baseSnap.now + 10_000, reason: "corrupt" },
      ],
    };
    const afterNaN = matcher.propose({
      week: 0,
      snapshot: snapNaN,
      rng: new Rng(11),
      seed: 11,
      assessed: new Set(),
      markets: [],
    }) as { cand: MemberId; job: MemberId }[];
    expect(afterNaN.some(x => x.cand === target.cand)).toBe(false);
  });

  it("handles missing oracle job entries without crashing in greedyPopular", () => {
    const world = createCareerWorld({
      seed: 12,
      perCity: 12,
      jobsPerCity: 8,
      cities: ["nyc"],
      weeks: 2,
    });
    const snap = buildCareerSnapshot(world.pop, world.state);
    const firstJobId = world.pop.jobs[0]!.id;
    world.oracle.job.delete(firstJobId);

    const intros = greedyPopular(world).propose({
      week: 0,
      snapshot: snap,
      rng: new Rng(12),
      seed: 12,
      assessed: new Set(),
      markets: [],
    });
    expect(Array.isArray(intros)).toBe(true);
  });
});
