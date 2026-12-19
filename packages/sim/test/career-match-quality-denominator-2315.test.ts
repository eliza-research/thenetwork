import { describe, expect, test } from "vitest";
import { careerMetrics } from "../src/apps/career/metrics.ts";

const flow = (cand: string, job: string) => ({
  cand, job, delivered: true, replied: false, yes: false, expired: false, reviewed: false,
  employerYes: false, interviewed: false, offered: false, accepted: false, qualified: false,
  roleClosed: false, minor: false, scam: false, scamContact: false, unverified: false,
  noRange: false, fake: false,
});

describe("careerMetrics match quality", () => {
  test("an unscored delivered intro does not dilute the match-quality rates", () => {
    const cand = { truth: { seniority: 3, fake: false, overclaimGap: 0 }, stated: { skills: {}, demonstrated: ["x"], seniority: 3 } };
    const job = { id: "j1", seniority: 5, must: [{ skill: "x" }], hidden: { real: true }, openings: 1, postedWeek: 0 };
    const result = {
      world: {
        weeks: 1, underApplied: new Set(),
        pop: { candidates: [], jobs: [job], companies: [] },
        oracle: { cand: new Map([["c1", cand]]), job: new Map([["j1", job]]), company: new Map(), sealed: () => ({}) },
      },
      flows: [flow("c1", "j1"), flow("missing-cand", "missing-job")],
      hires: [], audits: [], closed: { deadline: 0, external: 0 }, recruiterHours: 0,
      markets: [], assessed: new Set(),
    };
    expect(careerMetrics(result as never).matchQuality).toEqual({
      meanSeniorityGap: 2, seniorityMismatchRate: 1, demonstratedCraftShare: 1,
      overclaimedIntroRate: 0, paceAlignmentMean: 0,
    });
  });
});
