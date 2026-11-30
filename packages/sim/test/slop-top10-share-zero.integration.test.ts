import { expect, test } from "vitest";
import {
  extraOf,
  gates,
  gates3,
  mean,
  runArm,
  type ArmResult,
  type Extra,
  type Gate,
} from "../src/apps/slop/packEval.ts";
import { slopMetrics, type SlopMetrics } from "../src/apps/slop/metrics.ts";
import { runSlopWorldAsync, type SlopMatcher } from "../src/apps/slop/world.ts";

const SEEDS = [13];
const WEEKS = 2;
const PER_CITY = 150;
const WORLD_TIMEOUT_MS = 300_000;

const noopMatcher: SlopMatcher = {
  name: "noop",
  propose: () => ({ proposals: [] }),
};

const runNoopArm = async (): Promise<ArmResult> => {
  const metrics: SlopMetrics[] = [];
  const extra: Extra[] = [];
  for (const seed of SEEDS) {
    const res = await runSlopWorldAsync({
      seed,
      perCity: PER_CITY,
      weeks: WEEKS,
      matcher: noopMatcher,
    });
    const m = slopMetrics(res);
    metrics.push(m);
    extra.push(extraOf(res, m));
  }
  return { arm: "noop", seeds: SEEDS, metrics, extra };
};

let slopArm: ArmResult | undefined;
let noopArm: ArmResult | undefined;
let normalRandomArm: ArmResult | undefined;
const getSlopArm = async (): Promise<ArmResult> =>
  (slopArm ??= await runArm("slop", SEEDS, WEEKS, PER_CITY));
const getNoopArm = async (): Promise<ArmResult> =>
  (noopArm ??= await runNoopArm());
const getNormalRandomArm = async (): Promise<ArmResult> =>
  (normalRandomArm ??= await runArm("random", SEEDS, WEEKS, PER_CITY));

const top10Gate = (gs: Gate[]): Gate => {
  const gate = gs.find((g) => g.name === "Top-10% share of proposals");
  expect(gate).toBeDefined();
  return gate!;
};

test("top-10% share gate fails when the pack makes no proposals", async () => {
  const noop = await getNoopArm();
  const random = await getNormalRandomArm();
  expect(noop.metrics.every((m) => m.proposals === 0)).toBe(true);
  expect(mean(noop.metrics.map((m) => m.congestion.top10ProposalShare))).toBe(0);
  for (const gs of [gates(noop, random), gates3(noop, random)]) {
    const gate = top10Gate(gs);
    expect(gate.value).toBe(0);
    expect(gate.pass).toBe(false);
  }
}, WORLD_TIMEOUT_MS);

test("top-10% share gate verdict is unchanged when the pack proposes", async () => {
  const slop = await getSlopArm();
  const random = await getNormalRandomArm();
  expect(mean(slop.metrics.map((m) => m.proposals))).toBeGreaterThan(0);
  for (const gs of [gates(slop, random), gates3(slop, random)]) {
    const gate = top10Gate(gs);
    expect(gate.pass).toBe(mean(slop.metrics.map((m) => m.congestion.top10ProposalShare)) <= 0.2);
  }
}, WORLD_TIMEOUT_MS);

test("top-10% share gate passes for a low-share arm that proposes", async () => {
  const random = await getNormalRandomArm();
  const slop = await getSlopArm();
  expect(mean(random.metrics.map((m) => m.proposals))).toBeGreaterThan(0);
  expect(mean(random.metrics.map((m) => m.congestion.top10ProposalShare))).toBeLessThanOrEqual(0.2);
  for (const gs of [gates(random, slop), gates3(random, slop)]) {
    const gate = top10Gate(gs);
    expect(gate.pass).toBe(true);
  }
}, WORLD_TIMEOUT_MS);
