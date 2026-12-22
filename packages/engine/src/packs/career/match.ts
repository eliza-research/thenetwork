import type { MemberId, StructuredTagRecord } from "@thenetwork/core";
import {
  boundedTagDeltaPm,
  buildTagIdfTable,
  canBeMatched,
  DAY,
  directedTagAffinityPm,
  projectTagsForLane,
  type TagIdfTable,
} from "@thenetwork/core";
import { laneLimits, standingCeiling } from "../../../../core/src/generated/matchLane.ts";
import { standingFromEvidence, standingUncertaintyFor } from "../../../../core/src/generated/memberStanding.ts";
import { pairValueScale } from "../../../../core/src/generated/pairValue.ts";
import { memberReason } from "../../filters.ts";
import { careerCapitalAllowed } from "../../humanVector.ts";
import type { EntityStanding, EntityTags, MatchEntity, MatchProfile, Membership, PackVectors } from "../../match/profile.ts";
import type { World } from "../../world.ts";
import { networkVectors } from "../network/vectors.ts";
import {
  careerCofounderFactsOf,
  cofounderMaxBasePackCap,
  cofounderPackBound,
  cofounderPackValue,
  cofounderStructuredTagsFor,
  careerCofounderMemberships,
  careerCofounderTags,
} from "./cofounder.ts";
import {
  gigMemberships,
  gigPackBound,
  gigPackValue,
  gigStanding,
  gigStructuredTagsFor,
  gigTags,
  plantedGigOf,
} from "./gig.ts";
import { candidateOf, jobOf, profileOf, workModeAllows, worldScratch, type CandidateProfile, type JobProfile } from "./profile.ts";
import { careerMarkets } from "./rules.ts";

export const CAREER_ALLOWED_CAPITAL_DIMS = ["domain_craft", "verified_skill", "seniority", "work_style"] as const;

for (const dim of CAREER_ALLOWED_CAPITAL_DIMS) {
  if (!careerCapitalAllowed(dim)) throw new Error(`career firewall rejected dimension: ${dim}`);
}

function effectiveLevel(c: CandidateProfile, skill: string): number {
  const s = c.skills.get(skill);
  if (!s) return 0;
  return s.evidence === "claimed" ? Math.max(0, s.level - 1) : s.level;
}

export function mustChecks(c: CandidateProfile, j: JobProfile, claimedOnly = false): { skill: string; status: "met" | "partial" | "missing" }[] {
  return j.must.map(m => {
    const lvl = claimedOnly ? (c.skills.get(m.skill)?.level ?? 0) : effectiveLevel(c, m.skill);
    return { skill: m.skill, status: lvl >= m.min ? "met" as const : lvl >= m.min - 1 && lvl > 0 ? "partial" as const : "missing" as const };
  });
}

const NICE_LEVEL = 2;
const TOP_LEVEL = 5;

const levels = (skill: string, upTo: number): string[] => Array.from({ length: Math.max(0, upTo) }, (_, k) => `skill:${skill}:${k + 1}`);
const family = (f: string) => `family:${f}`;
const known = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x);

function jobEntityId(j: JobProfile, market: string, markets: number): string {
  const id = j.intentId ?? j.id;
  return markets > 1 ? `${id}@${market}` : id;
}
const candidateEntityId = (c: CandidateProfile, f: string): string => (c.families.length > 1 ? `${c.id}#${f}` : c.id);
const familyOfEntity = (c: CandidateProfile, e: MatchEntity): string => (e.id === c.id ? c.families[0]! : e.id.slice(c.id.length + 1));

const memberOk = (w: World, id: MemberId, role: "seeker" | "provider") =>
  memberReason(w, id, { lane: "Hire", category: "professional", role, format: "one_to_one", timeSensitive: false }) === null;

function hireMemberships(w: World, id: MemberId): Membership[] {
  const p = profileOf(w, id);
  if (!p || !known(p.seniority)) return [];
  if (p.kind === "job") {
    if (!workModeAllows(w, id, "jobsOffering")) return [];
    if (!p.family || !known(p.payMin) || !known(p.payMax) || !memberOk(w, id, "provider")) return [];
    const markets = careerMarkets(w, id);
    const capacity = p.seatCap ?? p.openings;
    return markets.map(market => ({ id: jobEntityId(p, market, markets.length), lane: "Hire" as const, side: "Offering" as const, market, capacity }));
  }
  if (!workModeAllows(w, id, "jobsSeeking")) return [];
  if (!known(p.floor) || !memberOk(w, id, "seeker")) return [];
  const capacity = Math.max(0, laneLimits("Hire").weeklyCapacity - (w.get(id)?.recentProactive ?? 0));
  return p.families.map(f => ({ id: candidateEntityId(p, f), lane: "Hire" as const, side: "Seeking" as const, market: p.market, capacity }));
}

function memberships(w: World, id: MemberId): Membership[] {
  const hire = hireMemberships(w, id);
  const gigs = gigMemberships(w, id);
  const cofounders = careerCofounderMemberships(w, id);
  return [...hire, ...gigs, ...cofounders];
}

const heldSkills = (c: CandidateProfile) => [...c.skills.keys()].flatMap(s => levels(s, effectiveLevel(c, s)));

function tags(w: World, e: MatchEntity): EntityTags {
  if (e.lane === "Cofounder") return careerCofounderTags(w, e.memberId);
  if (e.lane === "Gig") return gigTags(w, e);
  const j = jobOf(w, e.memberId);
  if (j) {
    return {
      offers: [family(j.family!)],
      seeks: [...j.must.flatMap(m => levels(m.skill, m.min)), ...j.nice.flatMap(s => levels(s, NICE_LEVEL))],
      interests: [family(j.family!)],
    };
  }
  const c = candidateOf(w, e.memberId)!;
  const f = family(familyOfEntity(c, e));
  return { offers: heldSkills(c), seeks: [f], interests: [f] };
}

const levelPoints = (level: number): number => Math.floor((Math.min(TOP_LEVEL, Math.max(1, Math.round(level))) - 1) * standingCeiling / (TOP_LEVEL - 1));

function standing(w: World, e: MatchEntity): EntityStanding {
  if (e.lane === "Cofounder") return networkVectors.standing(w, e);
  if (e.lane === "Gig") return gigStanding(w, e);
  const p = profileOf(w, e.memberId)!;
  const reviewed = p.kind === "job" ? new Set<string>() : new Set([
    p.seniorityReviewedIn,
    ...[...p.skills.values()].filter(s => s.level >= p.seniority!).map(s => s.reviewedIn),
  ].filter(id => id !== undefined));
  const hasAnyReviewedSkill = p.kind === "candidate" && [...p.skills.values()].some(s => s.reviewedIn !== undefined);
  const mi = w.get(e.memberId);
  const explicitlyUnverified = p.kind === "candidate"
    && p.seniorityReviewedIn === undefined
    && reviewed.size === 0
    && (p.fakeCue
      || w.input.qualityByMember?.[e.memberId]?.unverifiedHype === true
      || mi?.tags.has("hv:hype:pitch") === true
      || mi?.tags.has("career:seniority:unverified") === true
      || mi?.tags.has("career:seniority:unverified") === true
      || (hasAnyReviewedSkill && (p.seniority ?? 0) >= 4));
  const level = [{ points: levelPoints(p.seniority!), reviewed: !explicitlyUnverified }];
  const evidenceIds = [...new Set([p.seniorityFacetId, ...reviewed])].filter(id => id !== undefined);
  return { standing: standingFromEvidence(level), uncertainty: standingUncertaintyFor(reviewed.size, p.kind === "job"), evidenceIds };
}

const clampValue = (v: number) => Math.max(0, Math.min(pairValueScale, Math.round(v)));
function payHeadroom(floor: number, payMax: number): number {
  return clampValue(pairValueScale / 2 + Math.floor((payMax - floor) * pairValueScale * 5 / (2 * Math.max(20, floor))));
}
function payFit(payMin: number, payMax: number, floor: number): number {
  if (floor <= payMin) return pairValueScale;
  if (payMax <= payMin) return pairValueScale / 2;
  return clampValue(pairValueScale - Math.floor((floor - payMin) * (pairValueScale / 2) / (payMax - payMin)));
}

function workStylePaceDelta(c: CandidateProfile, j: JobProfile): number {
  if (!careerCapitalAllowed("work_style")) return 0;
  let delta = 0;
  if (j.mode && c.modes.has(j.mode)) delta += 15;
  if (c.startWeeks !== undefined && j.urgency > 1) {
    if (c.startWeeks <= 2) delta += j.urgency >= 3 ? 80 : 40;
    else if (c.startWeeks >= 8) delta -= j.urgency >= 3 ? 60 : 35;
  }
  return delta;
}

const EMPTY_HIRE_TAGS: readonly StructuredTagRecord[] = [];

function hireStructuredTagsFor(w: World, id: MemberId): readonly StructuredTagRecord[] {
  const map = w.input.entityTags;
  if (!map) return EMPTY_HIRE_TAGS;
  const cache = worldScratch(w, "hireStructuredTags", () => new Map<MemberId, readonly StructuredTagRecord[]>());
  const existing = cache.get(id);
  if (existing !== undefined) return existing;
  const raw = map[id];
  if (!raw || raw.length === 0) { cache.set(id, EMPTY_HIRE_TAGS); return EMPTY_HIRE_TAGS; }
  const member = w.get(id)?.m;
  const minor = !member || !canBeMatched(member.age);
  const projected = projectTagsForLane(raw, "Hire", minor, false);
  cache.set(id, projected);
  return projected;
}

function hireIdfOf(w: World): TagIdfTable | undefined {
  return worldScratch(w, "hireTagIdf", () => {
    const map = w.input.entityTags;
    if (!map) return undefined;
    const lists = w.ids.map(id => map[id]).filter((xs): xs is readonly StructuredTagRecord[] => !!xs && xs.length > 0);
    return lists.length ? buildTagIdfTable(lists, "Hire") : undefined;
  });
}

function employerResponsivenessDelta(w: World, jobId: MemberId): number {
  const cache = worldScratch(w, "employerResponsiveness", () => {
    const stats = new Map<MemberId, { sent: number; answered: number }>();
    // One application can leave several rows (a feedback row per member,
    // `<opp>:fb:<member>`); count it once, answered if any row answers.
    const applications = new Map<string, { seat: MemberId; answered: boolean }>();
    for (const r of w.interactions) {
      if (r.at > w.now || w.now - r.at > 60 * DAY) continue;
      const seat = r.participants.find(id => jobOf(w, id) !== null);
      const cand = r.participants.find(id => candidateOf(w, id) !== null);
      if (!seat || !cand) continue;
      const candAccepted = r.acceptedBy?.includes(cand) === true;
      // A completed interview or an accepted hire means the employer
      // answered, even when the feedback record carries no acceptedBy.
      // An expired probe the candidate never accepted is candidate
      // silence, not an employer non-answer.
      const empAnswered = r.acceptedBy?.includes(seat) === true || r.declinedBy?.includes(seat) === true
        || r.outcome === "completed" || r.hireAcceptedAt !== undefined;
      const countsAsSent = candAccepted || empAnswered;
      if (!countsAsSent) continue;
      const marker = r.id.indexOf(":fb:");
      const key = `${seat}\0${cand}\0${r.opportunityId ?? (marker < 0 ? r.id : r.id.slice(0, marker))}`;
      const seen = applications.get(key);
      if (seen) seen.answered ||= empAnswered;
      else applications.set(key, { seat, answered: empAnswered });
    }
    for (const { seat, answered } of applications.values()) {
      let cur = stats.get(seat);
      if (!cur) { cur = { sent: 0, answered: 0 }; stats.set(seat, cur); }
      cur.sent++;
      if (answered) cur.answered++;
    }
    return stats;
  });
  const st = cache.get(jobId);
  if (!st || st.sent < 2) return 0;
  const rate = st.answered / st.sent;
  if (rate >= 0.7) return 20;
  if (rate < 0.5) return -Math.round((60 * (0.5 - rate)) / 0.5);
  return 0;
}

function hireBasePackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  const ja = jobOf(w, a.memberId), cb = candidateOf(w, b.memberId);
  if (ja && cb) return clampValue(payFit(ja.payMin!, ja.payMax!, cb.floor!) + workStylePaceDelta(cb, ja));
  const ca = candidateOf(w, a.memberId), jb = jobOf(w, b.memberId);
  return ca && jb ? clampValue(payHeadroom(ca.floor!, jb.payMax!) + workStylePaceDelta(ca, jb) + employerResponsivenessDelta(w, jb.id)) : 0;
}

function packValue(w: World, a: MatchProfile, b: MatchProfile): number {
  if (a.lane === "Cofounder" || b.lane === "Cofounder") return cofounderPackValue(w, a, b);
  if (a.lane === "Gig" || b.lane === "Gig") return gigPackValue(w, a, b);
  const base = hireBasePackValue(w, a, b);
  if (!w.input.entityTags) return base;
  const tagsA = hireStructuredTagsFor(w, a.memberId);
  const tagsB = hireStructuredTagsFor(w, b.memberId);
  if (tagsA.length === 0 || tagsB.length === 0) return base;
  const aff = directedTagAffinityPm(tagsA, tagsB, hireIdfOf(w), "Hire");
  return clampValue(base + boundedTagDeltaPm(aff, "Hire"));
}

function packBound(w: World, a: MatchProfile, b: MatchProfile): number {
  if (a.lane === "Cofounder" || b.lane === "Cofounder") return cofounderPackBound(w, a, b);
  if (a.lane === "Gig" || b.lane === "Gig") return gigPackBound(w, a, b);
  const base = hireBasePackValue(w, a, b);
  const bothStructured = (a.packClass !== undefined && b.packClass !== undefined)
    ? ((a.packClass & 1) !== 0 && (b.packClass & 1) !== 0)
    : (hireStructuredTagsFor(w, a.memberId).length > 0 && hireStructuredTagsFor(w, b.memberId).length > 0);
  return clampValue(base + (bothStructured ? 80 : 0));
}

function hasStructuredForEntity(w: World, entity: Pick<MatchEntity, "memberId" | "lane">): boolean {
  if (!w.input.entityTags) return false;
  if (entity.lane === "Gig") return gigStructuredTagsFor(w, entity.memberId).length > 0;
  if (entity.lane === "Cofounder") return cofounderStructuredTagsFor(w, entity.memberId).length > 0;
  return hireStructuredTagsFor(w, entity.memberId).length > 0;
}

const packClasses = {
  of(w: World, entity: MatchEntity): number {
    let cls = hasStructuredForEntity(w, entity) ? 1 : 0;
    if (entity.lane === "Cofounder" && careerCofounderFactsOf(w, entity.memberId).remoteOk) cls |= 2;
    if (entity.lane === "Gig" && plantedGigOf(w, entity.memberId) !== null) cls |= 2;
    return cls;
  },
  cap(w: World, a: MatchProfile, packClass: number, untouched: boolean): number {
    if (a.lane === "Hire") return pairValueScale;
    const clsA = a.packClass ?? 0;
    const bothStructured = (clsA & 1) !== 0 && (packClass & 1) !== 0;
    if (a.lane === "Cofounder") {
      return Math.min(pairValueScale, cofounderMaxBasePackCap(w, a, (packClass & 2) !== 0) + (bothStructured ? 80 : 0));
    }
    if (untouched) return bothStructured ? 80 : 0;
    if ((clsA & 2) !== 0 || (packClass & 2) !== 0) return pairValueScale;
    return bothStructured ? pairValueScale : 920;
  },
};

export const careerVectors: PackVectors = { memberships, tags, standing, packValue, packBound, packClasses };
