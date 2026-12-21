import { describe, expect, it } from "vitest";
import { CareerOracle, ORACLE_PARAMS } from "../src/apps/career/oracle.ts";
import { generateCareerPopulation } from "../src/apps/career/persona.ts";

describe("CareerOracle numerical and domain guards", () => {
  it("avoids NaN in payHead when payMin is omitted or payFloor is non-positive", () => {
    const pop = generateCareerPopulation({ seed: 42, perCity: 6, jobsPerCity: 6 });
    const c = pop.candidates[0]!;
    const j = pop.jobs[0]!;
    const oracle = new CareerOracle(pop, 42);

    const maxOnlyJob = { ...j, payMin: undefined, payMax: c.truth.payFloor * 1.1 };
    const headMaxOnly = oracle.payHead(c, maxOnlyJob);
    expect(Number.isFinite(headMaxOnly)).toBe(true);
    expect(headMaxOnly).toBeCloseTo(0.1, 6);

    const zeroFloorCand = { ...c, truth: { ...c.truth, payFloor: 0 } };
    const headZeroFloor = oracle.payHead(zeroFloorCand, maxOnlyJob);
    expect(Number.isFinite(headZeroFloor)).toBe(true);
    expect(headZeroFloor).toBe(0.5);
  });

  it("reads skills via own properties only and rejects fractional must-have shortfalls in qualified()", () => {
    const pop = generateCareerPopulation({ seed: 9, perCity: 4, jobsPerCity: 4 });
    const baseC = pop.candidates[0]!;
    const baseJ = pop.jobs[0]!;
    const oracle = new CareerOracle(pop, 9);

    const job = {
      ...baseJ,
      mode: "remote" as const,
      credRequired: undefined,
      sponsors: true,
      payMin: 100_000,
      payMax: 200_000,
      seniority: 3,
      must: [
        { skill: "toString", min: 3 },
        { skill: "typescript", min: 3 },
      ],
      nice: ["constructor"],
      hidden: { ...baseJ.hidden, real: true },
    };
    const cand = {
      ...baseC,
      stated: {
        ...baseC.stated,
        auth: true,
        needsSponsor: false,
        seniority: 3,
        skills: { typescript: 3 },
      },
      truth: {
        ...baseC.truth,
        fake: false,
        modes: ["remote" as const],
        seniority: 3,
        payFloor: 120_000,
        skills: { typescript: 1.5 },
      },
    };

    // Inherited Object.prototype.toString must not be treated as a skill level
    expect(Number.isFinite(oracle.claimedCoverage(cand, job))).toBe(true);
    expect(Number.isFinite(oracle.quality(cand, job))).toBe(true);

    // Fractional shortfall of 1.5 (> 1) must fail qualified()
    const fracJob = { ...job, must: [{ skill: "typescript", min: 3 }] };
    expect(oracle.qualified(cand, fracJob)).toBe(false);

    // Two fractional shortfalls of 0.5 each (> 1 short skill) must fail qualified()
    const twoShortJob = {
      ...job,
      must: [
        { skill: "typescript", min: 3 },
        { skill: "sql", min: 3 },
      ],
    };
    const twoShortCand = {
      ...cand,
      truth: { ...cand.truth, skills: { typescript: 2.5, sql: 2.5 } },
    };
    expect(oracle.qualified(twoShortCand, twoShortJob)).toBe(false);
  });

  it("handles missing company lookups and zero offerScale without crashing or returning NaN", () => {
    const pop = generateCareerPopulation({ seed: 13, perCity: 4, jobsPerCity: 4 });
    const c = pop.candidates[0]!;
    const orphanJob = { ...pop.jobs[0]!, company: "nonexistent-co", hidden: { ...pop.jobs[0]!.hidden, real: true } };
    const oracle = new CareerOracle(pop, 13, { ...ORACLE_PARAMS, offerScale: 0 });

    const pEmp = oracle.pEmployerYes(c, orphanJob, true);
    expect(Number.isFinite(pEmp)).toBe(true);
    expect(pEmp).toBeGreaterThanOrEqual(0);
    expect(pEmp).toBeLessThanOrEqual(1);

    const pPass = oracle.pPass(c, orphanJob);
    expect(Number.isFinite(pPass)).toBe(true);
    expect(pPass === 0 || pPass === 1).toBe(true);
  });
});
