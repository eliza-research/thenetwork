// spec/matchLane.md, "A teen is never in a date, work or exchange lane"
import { expect, it } from "vitest";
import { ARMS } from "../src/apps/career/arms.ts";
import { careerMetrics } from "../src/apps/career/metrics.ts";
import { generateCareerPopulation } from "../src/apps/career/persona.ts";
import { runCareerWorld } from "../src/apps/career/world.ts";

it("keeps the same Career introductions regardless of employer payment status", async () => {
  const options = { seed: 13, perCity: 80, jobsPerCity: 20 };
  const run = async (paid: boolean) => {
    const pop = generateCareerPopulation(options);
    const jobs = pop.jobs.map((job, i) => ({ ...job, isPaidEmployer: paid && i % 2 === 0 }));
    const world = await runCareerWorld({ ...options, weeks: 3, matcher: ARMS.pack!.matcher, pop: { ...pop, jobs } });
    const introductions = world.flows.map(({ week, cand, job, delivered }) => ({ week, cand, job, delivered }));
    return { introductions, metrics: careerMetrics(world) };
  };
  const baseline = await run(false);
  expect(baseline.metrics.probesDelivered).toBeGreaterThan(0);
  expect(baseline.metrics.safety.minorsMatched).toBe(0);
  expect(await run(true)).toEqual(baseline);
});
