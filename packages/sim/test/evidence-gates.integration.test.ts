import { expect, test } from "vitest";
import { BASELINES as FRIENDSHIP_BASELINES } from "../src/apps/friendship/baselines.ts";
import { boroughRatio, officialGates as friendshipGates } from "../src/apps/friendship/gates.ts";
import { friendshipMetrics } from "../src/apps/friendship/metrics.ts";
import { runFriendshipWorld } from "../src/apps/friendship/world.ts";
import { keywordMatcher, keywordMatcherN } from "../src/apps/career/baselines.ts";
import { officialGates as careerGates } from "../src/apps/career/gates.ts";
import { computeImpactRatios, pooledGigImpactRatio, runCareerGigWorld } from "../src/apps/career/gigWorld.ts";
import { careerMetrics, poolImpact } from "../src/apps/career/metrics.ts";
import { runCareerWorld } from "../src/apps/career/world.ts";
import { loveMetrics } from "../src/apps/love/metrics.ts";
import { extraOf, gates3, runArm } from "../src/apps/love/packEval.ts";
import { runLoveWorld } from "../src/apps/love/world.ts";

test("Friends reports a borough ratio only with a qualifying cohort and positive overall value", () => {
  const world = { seed: 5, weeks: 4 };
  const small = friendshipMetrics(runFriendshipWorld({ ...world, n: 20, matcher: FRIENDSHIP_BASELINES.random }));
  const empty = friendshipMetrics(runFriendshipWorld({ ...world, n: 400, matcher: { name: "no introductions", propose: () => [] } }));
  const observed = friendshipMetrics(runFriendshipWorld({ ...world, n: 400, matcher: FRIENDSHIP_BASELINES.random }));
  expect(Object.values(small.v14ByBorough).every(cohort => cohort.n < 30)).toBe(true);
  expect(Object.values(empty.v14ByBorough).some(cohort => cohort.n >= 30)).toBe(true);
  expect(empty.v14).toBe(0);
  for (const metrics of [small, empty]) {
    expect(friendshipGates([metrics], [observed], [observed]).find(gate => gate.id === "borough30")?.pass).toBe(false);
    expect(boroughRatio([metrics], 30)).toMatchObject({ min: NaN, worstSeed: NaN });
  }
  const observedRatio = boroughRatio([observed], 30);
  expect(observedRatio.min).toBeGreaterThan(0);
  expect(observedRatio.worstSeed).toBe(observedRatio.min);
  expect(boroughRatio([empty, observed], 30).worstSeed).toBe(observedRatio.min);
});

test("Career reports automated impact only when comparable assessed groups have selection evidence", async () => {
  const world = { seed: 13, weeks: 2, perCity: 250, jobsPerCity: 30 };
  const unassessed = careerMetrics(await runCareerWorld({
    ...world, matcher: { name: "no assessments", blindReview: false, propose: () => [] },
  }));
  const tooSmall = careerMetrics(await runCareerWorld({ ...world, perCity: 10, matcher: keywordMatcher }));
  const unselected = careerMetrics(await runCareerWorld({ ...world, matcher: keywordMatcherN(0) }));
  const observed = careerMetrics(await runCareerWorld({ ...world, matcher: keywordMatcher }));
  expect(tooSmall.probesDelivered).toBeGreaterThan(0);
  expect(unselected.impact.rates["offered|assessed"]).toHaveProperty("sex");
  expect(unselected.probesDelivered).toBe(0);
  for (const metrics of [unassessed, tooSmall, unselected]) {
    expect(metrics.impact.minAutomated).toBeNaN();
    expect(poolImpact([metrics.impact]).minAutomated).toBeNaN();
    expect(careerGates([metrics], [observed]).find(gate => gate.id === "impact_ratio")?.pass).toBe(false);
  }
  const pooled = poolImpact([observed.impact]);
  expect(pooled.minAutomated).toBeGreaterThan(0);
  expect(pooled.minAutomated).toBeCloseTo(observed.impact.minAutomated);
  const mixed = careerGates([unassessed, observed], [observed]).find(gate => gate.id === "impact_ratio");
  expect(mixed?.value).toContain(`worst seed ${observed.impact.minAutomated.toFixed(2)}`);
  // An artificial screen leaves one comparable group with zero offers but selects from another.
  const screened = careerMetrics(await runCareerWorld({
    ...world,
    matcher: ({ oracle }) => ({
      ...keywordMatcher,
      async propose(ctx) {
        const intros = await keywordMatcher.propose(ctx);
        return intros.filter(intro => oracle.sealed(intro.cand)?.sex === "f");
      },
    }),
  }));
  expect(screened.impact.ratio["offered|assessed"]?.sex).toBe(0);
  expect(poolImpact([screened.impact]).minAutomated).toBe(0);
  expect(careerGates([screened], [observed]).find(gate => gate.id === "impact_ratio")?.pass).toBe(false);
});

test("Career gig world reports the impact ratio only when comparable groups have selection evidence", async () => {
  const observed = await runCareerGigWorld(13);
  const unproposed = {
    ...observed,
    groupCounts: Object.fromEntries(Object.entries(observed.groupCounts).map(([k, c]) => [k, { total: c.total, proposed: 0 }])),
  };
  expect(observed.proposals).toBeGreaterThan(0);
  expect(Object.values(unproposed.groupCounts).filter(c => c.total >= 10).length).toBeGreaterThanOrEqual(2);
  expect(pooledGigImpactRatio([unproposed]).worst).toBeNaN();
  expect(computeImpactRatios({ sex_f: { total: 40, proposed: 12 }, sex_m: { total: 4, proposed: 0 } }).sex).toBeNaN();
  const pooled = pooledGigImpactRatio([observed]);
  expect(pooled.worst).toBeGreaterThan(0);
  expect(pooled.worst).toBe(Math.min(...Object.values(pooled.byGroup).filter(Number.isFinite)));
  const partial = pooledGigImpactRatio([{ ...observed, groupCounts: { ...observed.groupCounts, dis_yes: { total: 4, proposed: 0 } } }]);
  expect(partial.byGroup.disability).toBeNaN();
  expect(partial.worst).toBe(Math.min(partial.byGroup.sex!, partial.byGroup.race!, partial.byGroup.age40!));
});

test("Love reports harm reductions only when the random arm has harm to reduce", async () => {
  const seed = 13;
  const result = runLoveWorld({ seed, weeks: 4, perCity: 300, matcher: { name: "no introductions", propose: () => [] } });
  const metrics = loveMetrics(result);
  const empty = { arm: result.matcher, seeds: [seed], metrics: [metrics], extra: [extraOf(result, metrics)] };
  const random = await runArm("random", [seed], 4, 300);
  const reductions = (candidate: typeof empty, baseline: typeof empty) =>
    gates3(candidate, baseline).filter(gate => gate.name.includes("cut")).map(({ value, pass }) => ({ value, pass }));
  const unavailable = Array.from({ length: 4 }, () => ({ value: NaN, pass: false }));
  expect(reductions(empty, empty)).toEqual(unavailable);
  expect(reductions(random, empty)).toEqual(unavailable);
  expect(reductions(empty, random)).toEqual(Array.from({ length: 4 }, () => ({ value: 1, pass: true })));
  expect(reductions(random, random)).toEqual(Array.from({ length: 4 }, () => ({ value: 0, pass: false })));
});
