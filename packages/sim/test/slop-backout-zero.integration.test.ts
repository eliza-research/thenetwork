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
  const slop = await getSlopArm();
  const random = await getNormalRandomArm();
  expect(mean(slop.metrics.map((m) => m.mutualYesRate))).toBeGreaterThan(0);
  for (const gs of [gates(slop, random), gates3(slop, random)]) {
    const gate = backoutGate(gs);
    expect(gate.pass).toBe(mean(slop.metrics.map((m) => m.backoutRate)) < 0.1);
  }
}, WORLD_TIMEOUT_MS);
