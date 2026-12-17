// spec/matchLane.md, "A teen is never in a date, work or exchange lane"
import { expect, it } from "vitest";
import { ARMS } from "../src/apps/peon/arms.ts";
import { peonMetrics } from "../src/apps/peon/metrics.ts";
import { generatePeonPopulation } from "../src/apps/peon/persona.ts";
import { runPeonWorld } from "../src/apps/peon/world.ts";

it("keeps the same Peon introductions regardless of employer payment status", async () => {
  const options = { seed: 13, perCity: 80, jobsPerCity: 20 };
  const run = async (paid: boolean) => {
    const pop = generatePeonPopulation(options);
    const jobs = pop.jobs.map((job, i) => ({ ...job, isPaidEmployer: paid && i % 2 === 0 }));
    const world = await runPeonWorld({ ...options, weeks: 3, matcher: ARMS.pack!.matcher, pop: { ...pop, jobs } });
    const introductions = world.flows.map(({ week, cand, job, delivered }) => ({ week, cand, job, delivered }));
    return { introductions, metrics: peonMetrics(world) };
  };
  const baseline = await run(false);
  expect(baseline.metrics.probesDelivered).toBeGreaterThan(0);
  expect(baseline.metrics.safety.minorsMatched).toBe(0);
  expect(await run(true)).toEqual(baseline);
});
