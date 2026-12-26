import { expect, test } from "vitest";
import {
  armBias,
  extraOf,
  gates3,
  mean,
  runArm,
  worldOptions,
  type ArmResult,
  type Extra,
  type Gate,
  type WorldSpec,
} from "../src/apps/love/packEval.ts";
import { loveMetrics, type LoveMetrics } from "../src/apps/love/metrics.ts";
import { runLoveWorldAsync, type LoveMatcher } from "../src/apps/love/world.ts";

const SEEDS = [14];
const WEEKS = 4;
const PER_CITY = 150;
const WORLD: WorldSpec = {
  verification: true,
  relay: true,
  review: 3,
  widen: true,
  checkin: true,
  photos: 1,
  rater: true,
};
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

const runMatcherArm = async (matcher: LoveMatcher, seeds: number[] = SEEDS): Promise<ArmResult> => {
  const metrics: LoveMetrics[] = [];
  const extra: Extra[] = [];
  const wo = worldOptions(WORLD);
  for (const seed of seeds) {
    const res = await runLoveWorldAsync({
      seed,
      perCity: PER_CITY,
      weeks: WEEKS,
      matcher,
      ...wo,
    });
    const m = loveMetrics(res);
    metrics.push(m);
    extra.push(extraOf(res, m));
  }
  return { arm: matcher.name, seeds, metrics, extra };
};

let loveArm: ArmResult | undefined;
let noopArm: ArmResult | undefined;
let selfPairArm: ArmResult | undefined;
let randomArm: ArmResult | undefined;
const getLoveArm = async (): Promise<ArmResult> =>
  (loveArm ??= await runArm("love", SEEDS, WEEKS, PER_CITY, undefined, WORLD));
const getNoopArm = async (): Promise<ArmResult> =>
  (noopArm ??= await runMatcherArm(noopMatcher));
const getSelfPairArm = async (): Promise<ArmResult> =>
  (selfPairArm ??= await runMatcherArm(selfPairMatcher));
const getRandomArm = async (): Promise<ArmResult> =>
  (randomArm ??= await runArm("random", SEEDS, WEEKS, PER_CITY, undefined, WORLD));

const quintileGate = (gs: Gate[]): Gate => {
  const gate = gs.find((g) => g.name.startsWith("Lowest rating quintile dates vs overall"));
  expect(gate).toBeDefined();
  return gate!;
};

test("lowest-quintile gate fails when the pack holds no dates", async () => {
  const noop = await getNoopArm();
  const random = await getRandomArm();
  expect(mean(noop.metrics.map((m) => m.dates))).toBe(0);
  const gate = quintileGate(gates3(noop, random));
  expect(gate.value).toBe(1);
  expect(gate.pass).toBe(false);
}, WORLD_TIMEOUT_MS);

test("lowest-quintile gate passes on a real passing love arm", async () => {
  const love = await getLoveArm();
  const random = await getRandomArm();
  expect(love.metrics.every((m) => m.dates > 0)).toBe(true);
  const q = armBias(love).quintile;
  expect(q).toBeDefined();
  expect(q!.min.dates.ratio).toBeGreaterThanOrEqual(0.85);
  const gate = quintileGate(gates3(love, random));
  expect(gate.pass).toBe(true);
}, WORLD_TIMEOUT_MS);

test("lowest-quintile gate fails on a mixed multi-seed arm containing a zero-date seed", async () => {
  const noop = await getNoopArm();
  const love = await getLoveArm();
  const random = await getRandomArm();
  const mixed: ArmResult = {
    arm: "mixed",
    seeds: [13, 14],
    metrics: [noop.metrics[0]!, love.metrics[0]!],
    extra: [noop.extra[0]!, love.extra[0]!],
  };
  expect(mean(mixed.metrics.map((m) => m.dates))).toBeGreaterThan(0);
  const q = armBias(mixed).quintile;
  expect(q).toBeDefined();
  expect(q!.min.dates.ratio).toBeGreaterThanOrEqual(0.85);
  const gate = quintileGate(gates3(mixed, random));
  expect(gate.pass).toBe(false);
}, WORLD_TIMEOUT_MS);

test("lowest-quintile gate fails when the pack proposes self-pairs and produces no dates", async () => {
  const selfPair = await getSelfPairArm();
  const random = await getRandomArm();
  expect(mean(selfPair.metrics.map((m) => m.proposals))).toBeGreaterThan(0);
  expect(mean(selfPair.metrics.map((m) => m.dates))).toBe(0);
  const gate = quintileGate(gates3(selfPair, random));
  expect(gate.value).toBe(1);
  expect(gate.pass).toBe(false);
}, WORLD_TIMEOUT_MS);
