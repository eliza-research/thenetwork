import { expect, test } from "vitest";
import { BASELINES } from "../src/apps/love/baselines.ts";
import {
  extraOf,
  gates,
  gates3,
  mean,
  runArm,
  type ArmResult,
  type Extra,
  type Gate,
} from "../src/apps/love/packEval.ts";
import { loveMetrics, type LoveMetrics } from "../src/apps/love/metrics.ts";
import { runLoveWorldAsync, type LoveMatcher } from "../src/apps/love/world.ts";

const SEEDS = [13];
const WEEKS = 2;
const PER_CITY = 150;
const WORLD_TIMEOUT_MS = 300_000;

const noopMatcher: LoveMatcher = {
  name: "noop",
  propose: () => ({ proposals: [] }),
};

const selfPairMatcher: LoveMatcher = {
  name: "self-pair",
  propose: (ctx) => {
    const pool = [...ctx.profiles.values()].filter((v) => v.matchable && !v.paused);
    return pool.map((v) => ({ first: v.id, partner: v.id, city: v.homeCity, activity: "drinks", options: [0, 1, 2] }));
  },
};

const runMatcherArm = async (matcher: LoveMatcher): Promise<ArmResult> => {
  const metrics: LoveMetrics[] = [];
  const extra: Extra[] = [];
  for (const seed of SEEDS) {
    const res = await runLoveWorldAsync({
      seed,
      perCity: PER_CITY,
      weeks: WEEKS,
      matcher,
    });
    const m = loveMetrics(res);
    metrics.push(m);
    extra.push(extraOf(res, m));
  }
  return { arm: matcher.name, seeds: SEEDS, metrics, extra };
};

const runNoopArm = (): Promise<ArmResult> => runMatcherArm(noopMatcher);
const runSelfPairArm = (): Promise<ArmResult> => runMatcherArm(selfPairMatcher);

let loveArm: ArmResult | undefined;
let noopArm: ArmResult | undefined;
let selfPairArm: ArmResult | undefined;
let normalRandomArm: ArmResult | undefined;
const getLoveArm = async (): Promise<ArmResult> =>
  (loveArm ??= await runArm("love", SEEDS, WEEKS, PER_CITY));
const getNoopArm = async (): Promise<ArmResult> =>
  (noopArm ??= await runNoopArm());
const getSelfPairArm = async (): Promise<ArmResult> =>
  (selfPairArm ??= await runSelfPairArm());
const getNormalRandomArm = async (): Promise<ArmResult> =>
  (normalRandomArm ??= await runArm("random", SEEDS, WEEKS, PER_CITY));

const backoutGate = (gs: Gate[]): Gate => {
  const gate = gs.find((g) => g.name === "Back-outs at reveal");
  expect(gate).toBeDefined();
  return gate!;
};

test("back-out gate fails when no mutual yes was observed", async () => {
  const noop = await getNoopArm();
  const random = await getNormalRandomArm();
  expect(mean(noop.metrics.map((m) => m.mutualYesRate))).toBe(0);
  expect(mean(noop.metrics.map((m) => m.backoutRate))).toBe(0);
  for (const gs of [gates(noop, random), gates3(noop, random)]) {
    const gate = backoutGate(gs);
    expect(gate.value).toBe(0);
    expect(gate.pass).toBe(false);
  }
}, WORLD_TIMEOUT_MS);

test("back-out gate verdict is unchanged when mutual yeses were observed", async () => {
  const love = await getLoveArm();
  const random = await getNormalRandomArm();
  expect(mean(love.metrics.map((m) => m.mutualYesRate))).toBeGreaterThan(0);
  for (const gs of [gates(love, random), gates3(love, random)]) {
    const gate = backoutGate(gs);
    expect(gate.pass).toBe(mean(love.metrics.map((m) => m.backoutRate)) < 0.1);
  }
}, WORLD_TIMEOUT_MS);

test("back-out gate fails when the pack proposes but observes no mutual yes", async () => {
  const selfPair = await getSelfPairArm();
  const random = await getNormalRandomArm();
  expect(mean(selfPair.metrics.map((m) => m.proposals))).toBeGreaterThan(0);
  expect(mean(selfPair.metrics.map((m) => m.mutualYesRate))).toBe(0);
  expect(mean(selfPair.metrics.map((m) => m.backoutRate))).toBe(0);
  for (const gs of [gates(selfPair, random), gates3(selfPair, random)]) {
    const gate = backoutGate(gs);
    expect(gate.value).toBe(0);
    expect(gate.pass).toBe(false);
  }
}, WORLD_TIMEOUT_MS);

test("two yeses without a single agreed time cannot pass the reveal gate", async () => {
  const result = await runLoveWorldAsync({ seed: 7, perCity: 150, weeks: 4, matcher: BASELINES.random });
  const unresolved = { ...result, flows: result.flows.filter(f => f.mutualYes && !f.revealed) };
  const m = loveMetrics(unresolved);
  expect(m.mutualYesRate).toBeGreaterThan(0);
  const arm = { arm: result.matcher, seeds: [7], metrics: [m], extra: [extraOf(unresolved, m)] };
  const random = await getNormalRandomArm();
  for (const evaluate of [gates, gates3]) expect(backoutGate(evaluate(arm, random)).pass).toBe(false);
}, WORLD_TIMEOUT_MS);
