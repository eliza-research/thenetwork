// Career candidates from the bounded match search (w.match): candidate -> jobs and job ->
// candidates in the Hire lane. Each profile reads only its own search result, so no generator
// compares every candidate with every job.
import { pairCandidate, searchFor } from "../../genkit.ts";
import type { MatchProfile } from "../../match/profile.ts";
import type { GeneratorSpec } from "../../pack.ts";
import type { Candidate } from "../../types.ts";
import type { World } from "../../world.ts";
import { careerCofounderGenerator } from "./cofounder.ts";
import { GIG_GENERATORS } from "./gig.ts";
import { sides } from "./profile.ts";

function hireIntro(w: World, generator: string, own: MatchProfile, other: MatchProfile, value: number): Candidate[] {
  if (own.memberId === other.memberId || !Number.isFinite(value)) return [];
  const s = sides(w, [own.memberId, other.memberId]);
  if (!s) return [];
  const { cand, job } = s;
  const evidence = [...new Set(job.must.map(m => cand.skills.get(m.skill)?.facetId).filter((x): x is string => !!x))];
  const jobEvidence = [...new Set(job.shareFacetIds)].slice(0, 3);
  return [pairCandidate(w, own, other, value, {
    kind: "intro", generator, category: "professional",
    roles: { [cand.id]: "seeker", [job.id]: "provider" }, format: "one_to_one",
    objective: `Interview intro: ${job.title}`,
    anchor: { type: "intent", id: job.intentId ?? job.id, label: job.title },
    evidence: { [cand.id]: evidence, [job.id]: jobEvidence },
    channels: new Set(["tag"]),
  })];
}

/** One generator per Hire side: every profile of it turns its kept search results into candidates. */
function fromSearch(name: string, side: MatchProfile["side"]): GeneratorSpec {
  const spec: GeneratorSpec = {
    name,
    run(ctx) {
      return ctx.w.match.profiles
        .filter(p => p.lane === "Hire" && p.side === side)
        .flatMap(p => searchFor(ctx, p).kept.flatMap(k => hireIntro(ctx.w, name, p, k.profile, k.value)));
    },
  };
  return Object.freeze(spec);
}

export const CAREER_GENERATORS: readonly GeneratorSpec[] = Object.freeze([
  fromSearch("candidate_to_jobs", "Seeking"),
  fromSearch("job_to_candidates", "Offering"),
  ...GIG_GENERATORS,
  careerCofounderGenerator,
]);
