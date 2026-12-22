import { describe, expect, it } from "vitest";
import { generateCareerPopulation } from "../src/apps/career/persona.ts";
import { CAREER_WORLD_START } from "../src/apps/career/snapshot.ts";
import { CAND_CAP, createCareerWorld, runCareerWorld } from "../src/apps/career/world.ts";

describe("career world hold, cap, range, and openings guards", () => {
  it("clamps negative and non-finite initial openings in createCareerWorld", () => {
    const pop = generateCareerPopulation({ seed: 11, perCity: 3, jobsPerCity: 4 });
    const jobs = pop.jobs.map((j, i) =>
      i === 0 ? { ...j, openings: -3 } : i === 1 ? { ...j, openings: Number.NaN } : j,
    );
    const world = createCareerWorld({ seed: 11, weeks: 1, pop: { ...pop, jobs } });
    expect(world.state.openings.get(jobs[0]!.id)).toBe(0);
    expect(world.state.openings.get(jobs[1]!.id)).toBe(0);
  });

  it("enforces weeklyCap when NaN is supplied and marks missing payMin as noRange", async () => {
    const pop = generateCareerPopulation({ seed: 12, perCity: 4, jobsPerCity: 8 });
    const cand = pop.candidates.find(c => !c.truth.isMinor && !c.truth.fake)!;
    const candFixed = { ...cand, joinWeek: 0 };
    const jobs = pop.jobs.slice(0, CAND_CAP + 2).map((j, i) => ({
      ...j,
      postedWeek: 0,
      openings: 2,
      payMin: i === 0 ? undefined : j.payMin,
      payMax: i === 0 ? 150 : j.payMax,
    }));

    const res = await runCareerWorld({
      seed: 12,
      weeks: 1,
      pop: { ...pop, candidates: [candFixed], jobs },
      matcher: {
        name: "nan-cap",
        blindReview: true,
        weeklyCap: Number.NaN,
        propose() {
          return jobs.map(j => ({ cand: candFixed.id, job: j.id }));
        },
      },
    });

    // NaN weeklyCap must fall back to CAND_CAP instead of bypassing the cap entirely
    expect(res.flows.filter(f => f.delivered).length).toBeLessThanOrEqual(CAND_CAP);
    expect(res.flows.some(f => f.dropped === "cap")).toBe(true);
    // Missing payMin with defined payMax must still be flagged as noRange
    expect(res.flows[0]?.noRange).toBe(true);
  });

  it("respects safetyHold expiry window in runCareerWorld instead of holding expired records forever", async () => {
    const pop = generateCareerPopulation({ seed: 13, perCity: 3, jobsPerCity: 3 });
    const cand = { ...pop.candidates.find(c => !c.truth.isMinor && !c.truth.fake)!, joinWeek: 0 };
    const job = { ...pop.jobs[0]!, postedWeek: 0, openings: 2 };

    const res = await runCareerWorld({
      seed: 13,
      weeks: 1,
      pop: { ...pop, candidates: [cand], jobs: [job] },
      matcher: (w) => {
        // Place an already-expired safety hold before week 0 begins
        w.state.safetyHolds.push({
          memberId: cand.id,
          from: CAREER_WORLD_START - 10 * 86_400_000,
          to: CAREER_WORLD_START - 86_400_000,
          reason: "expired",
        });
        return {
          name: "expired-hold-probe",
          blindReview: true,
          propose() {
            return [{ cand: cand.id, job: job.id }];
          },
        };
      },
    });

    expect(res.flows[0]?.dropped).not.toBe("held");
    expect(res.flows[0]?.delivered).toBe(true);
  });
});
