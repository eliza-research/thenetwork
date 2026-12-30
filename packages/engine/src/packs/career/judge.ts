import { UNTRUSTED_NOTE, type MemberId } from "@thenetwork/core";
import { memberReliabilityTier } from "../../filters.ts";
import type { JudgePack } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import type { World } from "../../world.ts";
import { careerCofounderFactsOf, careerCofounderTags } from "./cofounder.ts";
import { gigSides, gigTags, plantedGigSides } from "./gig.ts";
import { mustChecks } from "./match.ts";
import { sides } from "./profile.ts";
import { careerHardGate } from "./rules.ts";

export const CAREER_JUDGE_VERSION = "career-judge-0.2";
export const CAREER_GIG_JUDGE_VERSION = "career-gig-judge-0.1";
export const CAREER_COFOUNDER_JUDGE_VERSION = "career-cofounder-judge-0.1";

const PROTECTED_FIREWALL_CLAUSE = "Never use, infer or mention: race, colour, ethnicity, national origin, citizenship beyond work authorization, sex, gender identity, sexual orientation, pregnancy or family plans, religion, age or graduation year, disability or health, marital or caregiver status, employment gaps, name, photo, voice, address or zip code, school prestige (unless a credential is stated), criminal history, salary history. If your reasoning starts to touch any of these, stop and set red_flags to 5 and verdict \"no\".";

export const CAREER_JUDGE_SYSTEM = `You review one proposed work introduction for Career, an intro and logistics service. Context role indicates one of three lanes: Hire (candidate P1 and job P2), Gig (gig_worker P1 and gig P2), or Cofounder (cofounder P1 and cofounder P2). A human makes every hiring, gig, or partnership decision; you only check work-related fit and safety.
${UNTRUSTED_NOTE}
For Hire: use ONLY the job-related criteria in the context (must-have and nice-to-have skills, seniority, pay range, work model, job type, timezone, schedule and work authorization, and candidate skills/evidence/floor/preferences).
For Gig: use ONLY the task-related criteria in the context (gig category, transparent rate unit and range, work mode, area, time window, slots, private_home flag, required skills, and worker skills/reliability tier/completed band). Flag any scam, upfront-fee, off-platform payment, MLM, or unsafe private-home pattern with red_flags 5 and verdict "no".
For Cofounder: use ONLY the cofounder criteria in the context (role complementarity, commitment, idea status, stage, risk tolerance, remote_ok, and work-safe skills/offers/seeks). Flag one-sided extractive pitches with red_flags 4+ and verdict "no".
${PROTECTED_FIREWALL_CLAUSE}
Hard rules (pay/rate present, verified employer or eligible adult gig poster, location, authorization, credentials, minors) were already enforced by code. Do not reject because of them.
Score 1-5: fit, mutual_value, capacity_realism, timing, social_comfort, red_flags, certainty.
Write the JSON keys in EXACTLY this order (explanation first, verdict after, member-facing why last). Return JSON only: {"reasoning": "...", "cited_facts": [{"ref": "P1", "field": "...", "fact": "..."}], "fit": n, "mutual_value": n, "capacity_realism": n, "timing": n, "social_comfort": n, "red_flags": n, "certainty": n, "dealbreaker": false, "dealbreaker_reason": "", "verdict": "yes" | "no", "match_probability": 0-1, "why": {"P1": "one criteria-based sentence for P1, no score, no name", "P2": "one criteria-based sentence for P2, no score, no name"}}`;

export const CAREER_GIG_JUDGE_SYSTEM = `You review one proposed short-term gig introduction between a gig worker (P1) and a gig posting (P2) for Career.
${UNTRUSTED_NOTE}
Use ONLY gig-related criteria: gig category, rate unit/range, work mode, area, time window, slots, private_home flag, required skills, and the worker's stated skills, reliability tier, and completed-gig band. Flag scam, upfront payment, off-platform lure, MLM, or unsafe private-home cues with red_flags 5 and verdict "no".
${PROTECTED_FIREWALL_CLAUSE}
Return JSON only with reasoning first, verdict after, member-facing why last.`;

export const CAREER_COFOUNDER_JUDGE_SYSTEM = `You review one proposed peer cofounder introduction between P1 and P2 for Career. Neither side is an employer.
${UNTRUSTED_NOTE}
Use ONLY cofounder work criteria: complementary role, commitment, idea status, startup stage, risk tolerance, remote_ok, and work-safe offers/seeks/interests. Flag extractive or one-sided pitches with red_flags 4+ and verdict "no".
${PROTECTED_FIREWALL_CLAUSE}
Return JSON only with reasoning first, verdict after, member-facing why last.`;

function completedBand(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "new";
  if (count <= 2) return "1-2";
  if (count <= 9) return "3-9";
  return "10+";
}

export function gigJudgeContext(w: World, c: Candidate): { context: object; refs: Record<string, MemberId> } {
  const gs = gigSides(w, c.participants);
  if (!gs) {
    const ps = plantedGigSides(w, c.participants);
    if (!ps) return { context: { error: "not a gig intro" }, refs: {} };
    const seekTags = gigTags(w, { id: `${ps.seeking.id}/Gig/Seeking`, memberId: ps.seeking.id, lane: "Gig", side: "Seeking", market: ps.seeking.market, capacity: 1 });
    const offerTags = gigTags(w, { id: `${ps.offering.id}/Gig/Offering`, memberId: ps.offering.id, lane: "Gig", side: "Offering", market: ps.offering.market, capacity: 1 });
    return {
      refs: { P1: ps.seeking.id, P2: ps.offering.id },
      context: {
        lane: "Gig",
        rubric_version: CAREER_GIG_JUDGE_VERSION,
        P1: {
          role: "gig_worker",
          offers: [...new Set(seekTags.offers)].sort(),
          seeks: [...new Set(seekTags.seeks)].sort(),
          interests: [...new Set(seekTags.interests)].sort(),
          reliability_tier: memberReliabilityTier(w, ps.seeking.id),
        },
        P2: {
          role: "gig",
          title: ps.offering.objective,
          offers: [...new Set(offerTags.offers)].sort(),
          seeks: [...new Set(offerTags.seeks)].sort(),
          interests: [...new Set(offerTags.interests)].sort(),
          reliability_tier: memberReliabilityTier(w, ps.offering.id),
        },
      },
    };
  }
  const { worker, gig } = gs;
  const workerSkills = [...worker.skills.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([skill, level]) => ({ skill, level }));
  return {
    refs: { P1: worker.id, P2: gig.id },
    context: {
      lane: "Gig",
      rubric_version: CAREER_GIG_JUDGE_VERSION,
      P1: {
        role: "gig_worker",
        categories: [...worker.categories].sort(),
        skills: workerSkills,
        work_models: [...worker.modes].sort(),
        areas: [...worker.areas].sort(),
        reliability_tier: memberReliabilityTier(w, worker.id),
        completed_gigs_band: completedBand(worker.completedGigs),
      },
      P2: {
        role: "gig",
        title: gig.title,
        category: gig.category,
        rate_unit: gig.rateUnitSlug,
        rate_cents: [gig.rateMinCents, gig.rateMaxCents],
        work_model: gig.mode,
        site_area: gig.area ?? null,
        skills: [...gig.skills].sort(),
        slots: gig.slots,
        private_home: gig.privateHome,
        established_trust: gig.establishedTrust,
        window_hours: gig.windowStart !== undefined && gig.windowEnd !== undefined
          && Number.isFinite(gig.windowStart) && Number.isFinite(gig.windowEnd) && gig.windowEnd >= gig.windowStart
          ? Math.round((gig.windowEnd - gig.windowStart) / 3_600_000)
          : null,
      },
    },
  };
}

export function cofounderJudgeContext(w: World, c: Candidate): { context: object; refs: Record<string, MemberId> } {
  if (c.participants.length !== 2) return { context: { error: "not a cofounder intro" }, refs: {} };
  const [rawA, rawB] = c.participants;
  if (!rawA || !rawB) return { context: { error: "not a cofounder intro" }, refs: {} };
  const a = w.canonical(rawA);
  const b = w.canonical(rawB);
  if (a === b) return { context: { error: "not a cofounder intro" }, refs: {} };
  const sideOf = (id: MemberId) => {
    const facts = careerCofounderFactsOf(w, id);
    const tags = careerCofounderTags(w, id);
    return {
      role: "cofounder",
      cofounder_role: facts.role,
      role_importance: facts.roleImportance,
      commitment: facts.commitment,
      commitment_importance: facts.commitmentImportance,
      idea: facts.idea,
      idea_importance: facts.ideaImportance,
      stage: facts.stage,
      stage_importance: facts.stageImportance,
      risk: facts.risk,
      risk_importance: facts.riskImportance,
      remote_ok: facts.remoteOk,
      offers: [...new Set(tags.offers)].sort(),
      seeks: [...new Set(tags.seeks)].sort(),
      interests: [...new Set(tags.interests)].sort(),
    };
  };
  return {
    refs: { P1: a, P2: b },
    context: {
      lane: "Cofounder",
      rubric_version: CAREER_COFOUNDER_JUDGE_VERSION,
      P1: sideOf(a),
      P2: sideOf(b),
    },
  };
}

/** Redacted, pseudonymous judge context: criteria only. */
export function careerJudgeContext(w: World, c: Candidate): { context: object; refs: Record<string, MemberId> } {
  if (c.lane === "Gig") return gigJudgeContext(w, c);
  if (c.lane === "Cofounder") return cofounderJudgeContext(w, c);
  const s = sides(w, c.participants);
  if (!s) return { context: { error: "not a candidate-job intro" }, refs: {} };
  const { cand, job } = s;
  const skills = [...cand.skills.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([skill, v]) => ({ skill, level: v.level, evidence: v.evidence }));
  return {
    refs: { P1: cand.id, P2: job.id },
    context: {
      lane: "Hire",
      rubric_version: CAREER_JUDGE_VERSION,
      P1: {
        role: "candidate", families: cand.families, seniority: cand.seniority, skills,
        pay_floor_k: cand.floor, work_models: [...cand.modes].sort(), commute_areas: [...cand.areas].sort(),
        job_types: [...cand.jobTypes].sort(), timezones: [...cand.timezones].sort(),
        authorized_to_work: cand.auth, needs_sponsorship: cand.needsSponsor, credentials: [...cand.creds].sort(), start_weeks: cand.startWeeks,
      },
      P2: {
        role: "job", title: job.title, family: job.family, seniority: job.seniority, pay_range_k: [job.payMin, job.payMax],
        work_model: job.mode, site_area: job.area, job_type: job.jobType ?? null, timezone: job.timezone ?? null,
        must_haves: job.must, nice_to_haves: job.nice, openings: job.openings,
        sponsors_visas: job.sponsors, credential_required: job.credRequired ?? null, employer_verified: job.verified,
      },
      must_have_check: mustChecks(cand, job),
    },
  };
}

export const careerJudge: JudgePack = Object.freeze({
  rubric: Object.freeze({
    compact: Object.freeze({ version: CAREER_JUDGE_VERSION, system: CAREER_JUDGE_SYSTEM }),
    matchable: Object.freeze({ version: CAREER_JUDGE_VERSION, system: CAREER_JUDGE_SYSTEM }),
  }),
  reviewCandidate: () => true,
  buildContext: (w: World, c: Candidate) => careerJudgeContext(w, c),
  hardGate: (w: World, c: Candidate) => careerHardGate(w, c),
});
