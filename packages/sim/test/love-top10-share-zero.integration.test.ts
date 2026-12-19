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

const runNoopArm = async (): Promise<ArmResult> => {
  const metrics: LoveMetrics[] = [];
  const extra: Extra[] = [];
  for (const seed of SEEDS) {
    const res = await runLoveWorldAsync({
      seed,
      perCity: PER_CITY,
      weeks: WEEKS,
      matcher: noopMatcher,
    });
    const m = loveMetrics(res);
    metrics.push(m);
    extra.push(extraOf(res, m));
  }
  return { arm: "noop", seeds: SEEDS, metrics, extra };
};

let loveArm: ArmResult | undefined;
let noopArm: ArmResult | undefined;
let normalRandomArm: ArmResult | undefined;
const getLoveArm = async (): Promise<ArmResult> =>
  (loveArm ??= await runArm("love", SEEDS, WEEKS, PER_CITY));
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
  const love = await getLoveArm();
  const random = await getNormalRandomArm();
  expect(mean(love.metrics.map((m) => m.proposals))).toBeGreaterThan(0);
  for (const gs of [gates(love, random), gates3(love, random)]) {
    const gate = top10Gate(gs);
    expect(gate.pass).toBe(mean(love.metrics.map((m) => m.congestion.top10ProposalShare)) <= 0.2);
  }
}, WORLD_TIMEOUT_MS);

test("top-10% share gate passes for a low-share arm that proposes", async () => {
  const random = await getNormalRandomArm();
  const love = await getLoveArm();
  expect(mean(random.metrics.map((m) => m.proposals))).toBeGreaterThan(0);
  expect(mean(random.metrics.map((m) => m.congestion.top10ProposalShare))).toBeLessThanOrEqual(0.2);
  for (const gs of [gates(random, love), gates3(random, love)]) {
    const gate = top10Gate(gs);
    expect(gate.pass).toBe(true);
  }
}, WORLD_TIMEOUT_MS);
