import { expect, test } from "vitest";
import {
  armBias,
  extraOf,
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

const quintileGate = (gs: Gate[]): Gate => {
  const gate = gs.find((g) => g.name.startsWith("Lowest rating quintile dates vs overall"));
  expect(gate).toBeDefined();
  return gate!;
};

test("lowest-quintile gate fails when the pack holds no dates", async () => {
  const noop = await getNoopArm();
  const random = await getNormalRandomArm();
  expect(mean(noop.metrics.map((m) => m.dates))).toBe(0);
  const gate = quintileGate(gates3(noop, random));
  expect(gate.value).toBe(1);
  expect(gate.pass).toBe(false);
}, WORLD_TIMEOUT_MS);

test("lowest-quintile gate verdict is unchanged when the pack holds dates", async () => {
  const slop = await getSlopArm();
  const random = await getNormalRandomArm();
  expect(mean(slop.metrics.map((m) => m.dates))).toBeGreaterThan(0);
  const q = armBias(slop).quintile;
  expect(q).toBeDefined();
  const gate = quintileGate(gates3(slop, random));
  expect(gate.pass).toBe(q!.min.dates.ratio >= 0.85);
}, WORLD_TIMEOUT_MS);
