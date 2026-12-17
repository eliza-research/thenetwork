// spec/corpHiringCompliance.md, "Two-phase NY GBL Art. 11 billing gate permits flat SaaS in Phase 1A and blocks contingent placement until licensed and audited"

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  rankRolesPaymentBlind,
  sanitizeRoleForCandidateRanking,
  type BillingKind,
  type EmployerRoleWithBilling,
} from "../../corporation/src/hiring/index.ts";
import { ARMS } from "../src/apps/career/arms.ts";
import { careerMetrics } from "../src/apps/career/metrics.ts";
import { generateCareerPopulation, type Job } from "../src/apps/career/persona.ts";
import { runCareerWorld } from "../src/apps/career/world.ts";

interface TieredEmployerJob extends Job {
  billingKind: BillingKind;
  monthlySaasCents: number;
  placementFeeCents: number;
  placementFeeBps: number;
  isPaidEmployer: boolean;
}

function toEmployerRoleWithBilling(job: TieredEmployerJob): EmployerRoleWithBilling {
  return {
    roleId: job.id,
    employerId: job.company,
    companyName: job.company,
    title: job.title,
    city: job.market,
    workMode: job.mode,
    compMinCents: job.payMin ? Math.round(job.payMin * 100) : 0,
    compMaxCents: job.payMax ? Math.round(job.payMax * 100) : 0,
    requiredSkills: job.must.map((m) => m.skill),
    niceSkills: [...job.nice],
    seniority: job.seniority <= 1 ? "junior" : job.seniority === 2 ? "mid" : job.seniority === 3 ? "senior" : "staff",
    department: job.family,
    sourceAts: "direct_intake",
    canonicalUrl: `https://ntwrk.work/roles/${job.id}`,
    verifiedEmployer: true,
    billingKind: job.billingKind,
    monthlySaasCents: job.monthlySaasCents,
    placementFeeCents: job.placementFeeCents,
    placementFeeBps: job.placementFeeBps,
    isPaidEmployer: job.isPaidEmployer,
  };
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

describe("Issue #1691: Bit-identical payment-blind candidate ranker determinism (peon.biz / ntwrk.work)", () => {
  it("produces bit-identical candidate match scores, rankings, and career-pack intros across unpaid organic, $299/mo, and $999/mo employer tiers", async () => {
    const seed = 13;
    const basePop = generateCareerPopulation({ seed, perCity: 80, jobsPerCity: 20 });

    const tierConfigs: ReadonlyArray<{
      readonly label: string;
      readonly billingKind: BillingKind;
      readonly monthlySaasCents: number;
      readonly placementFeeCents: number;
      readonly placementFeeBps: number;
      readonly isPaidEmployer: boolean;
    }> = [
      {
        label: "unpaid_organic",
        billingKind: "BillingOrganicUnpaid",
        monthlySaasCents: 0,
        placementFeeCents: 0,
        placementFeeBps: 0,
        isPaidEmployer: false,
      },
      {
        label: "saas_299_mo",
        billingKind: "BillingFlatSaas",
        monthlySaasCents: 29_900,
        placementFeeCents: 0,
        placementFeeBps: 0,
        isPaidEmployer: true,
      },
      {
        label: "saas_999_mo_plus_placement_meta",
        billingKind: "BillingFlatSaas",
        monthlySaasCents: 99_900,
        placementFeeCents: 2_000_000,
        placementFeeBps: 1_200,
        isPaidEmployer: true,
      },
    ];

    const dtoDigests: string[] = [];
    const directRankDigests: string[] = [];
    const careerWorldDigests: string[] = [];
    const careerMetricSnapshots: ReturnType<typeof careerMetrics>[] = [];

    for (const cfg of tierConfigs) {
      // Tag half the jobs with the active paid tier while leaving the other half unpaid organic
      const tieredJobs: TieredEmployerJob[] = basePop.jobs.map((job, idx) => ({
        ...job,
        billingKind: idx % 2 === 0 ? cfg.billingKind : "BillingOrganicUnpaid",
        monthlySaasCents: idx % 2 === 0 ? cfg.monthlySaasCents : 0,
        placementFeeCents: idx % 2 === 0 ? cfg.placementFeeCents : 0,
        placementFeeBps: idx % 2 === 0 ? cfg.placementFeeBps : 0,
        isPaidEmployer: idx % 2 === 0 ? cfg.isPaidEmployer : false,
      }));

      // 1) Sanitize every employer role through the payment-blind DTO boundary
      const rolesWithBilling = tieredJobs.map(toEmployerRoleWithBilling);
      const sanitizedDtos = rolesWithBilling.map((r) => sanitizeRoleForCandidateRanking(r));
      dtoDigests.push(sha256(sanitizedDtos));

      // 2) Rank all sanitized roles across sample candidates via rankRolesPaymentBlind
      const directRankings = basePop.candidates.slice(0, 25).map((cand) =>
        rankRolesPaymentBlind(
          {
            candidateId: cand.id,
            city: cand.market,
            skills: Object.keys(cand.stated.skills),
            seniority: cand.stated.seniority <= 1 ? "junior" : cand.stated.seniority === 2 ? "mid" : cand.stated.seniority === 3 ? "senior" : "staff",
            minCompCents: Math.round(cand.stated.floor * 100),
            acceptsRemote: cand.stated.modes.includes("remote"),
          },
          rolesWithBilling,
        ),
      );
      directRankDigests.push(sha256(directRankings));

      // 3) Run the real career-pack simulation matcher on the sanitized population (zero billing fields leaked)
      const sanitizedJobs: Job[] = tieredJobs.map((j) => {
        const { billingKind: _b, monthlySaasCents: _s, placementFeeCents: _p, placementFeeBps: _bps, isPaidEmployer: _paid, ...cleanJob } = j;
        return cleanJob;
      });
      const run = await runCareerWorld({
        seed,
        perCity: 80,
        jobsPerCity: 20,
        weeks: 3,
        matcher: ARMS.pack!.matcher,
        pop: { ...basePop, jobs: sanitizedJobs },
      });
      const introSequence = run.flows.map((f) => ({ week: f.week, cand: f.cand, job: f.job, delivered: f.delivered }));
      careerWorldDigests.push(sha256(introSequence));
      careerMetricSnapshots.push(careerMetrics(run));
    }

    // Bit-identical across unpaid organic vs $299/mo vs $999/mo
    expect(dtoDigests[1]).toBe(dtoDigests[0]);
    expect(dtoDigests[2]).toBe(dtoDigests[0]);

    expect(directRankDigests[1]).toBe(directRankDigests[0]);
    expect(directRankDigests[2]).toBe(directRankDigests[0]);

    expect(careerWorldDigests[1]).toBe(careerWorldDigests[0]);
    expect(careerWorldDigests[2]).toBe(careerWorldDigests[0]);

    expect(careerMetricSnapshots[1]).toEqual(careerMetricSnapshots[0]);
    expect(careerMetricSnapshots[2]).toEqual(careerMetricSnapshots[0]);
    // Zero minors matched in every run
    expect(careerMetricSnapshots[0]!.safety.minorsMatched).toBe(0);
  });
});
