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

export const CAREER_ALLOWED_CAPITAL_DIMS = Object.freeze(["domain_craft", "verified_skill", "seniority", "work_style"] as const);

for (const dim of CAREER_ALLOWED_CAPITAL_DIMS) {
  if (!careerCapitalAllowed(dim)) throw new Error(`career firewall rejected dimension: ${dim}`);
}

function effectiveLevel(c: CandidateProfile, skill: string): number {
  const s = c.skills.get(skill);
  if (!s || !Number.isFinite(s.level)) return 0;
  return s.evidence === "claimed" ? Math.max(0, s.level - 1) : Math.max(0, s.level);
}

export function mustChecks(c: CandidateProfile, j: JobProfile, claimedOnly = false): { skill: string; status: "met" | "partial" | "missing" }[] {
  return j.must.map(m => {
    const rawLvl = c.skills.get(m.skill)?.level;
    const lvl = claimedOnly ? (rawLvl !== undefined && Number.isFinite(rawLvl) ? Math.max(0, rawLvl) : 0) : effectiveLevel(c, m.skill);
    const min = Number.isFinite(m.min) ? m.min : Number.POSITIVE_INFINITY;
    return { skill: m.skill, status: lvl >= min ? "met" as const : lvl >= min - 1 && lvl > 0 ? "partial" as const : "missing" as const };
  });
}

const NICE_LEVEL = 2;
const TOP_LEVEL = 5;

const levels = (skill: string, upTo: number): string[] => Array.from({ length: Number.isFinite(upTo) ? Math.max(0, Math.floor(upTo)) : 0 }, (_, k) => `skill:${skill}:${k + 1}`);
const family = (f: string) => `family:${f}`;
const known = (x: number | undefined): x is number => x !== undefined && Number.isFinite(x);

function jobEntityId(j: JobProfile, market: string, markets: number): string {
  const id = j.intentId ?? j.id;
  return markets > 1 ? `${id}@${market}` : id;
}
const candidateEntityId = (c: CandidateProfile, f: string): string => (c.families.length > 1 ? `${c.id}#${f}` : c.id);
const familyOfEntity = (c: CandidateProfile, e: MatchEntity): string => (e.id === c.id ? (c.families[0] ?? "") : e.id.slice(c.id.length + 1));

const memberOk = (w: World, id: MemberId, role: "seeker" | "provider") =>
  memberReason(w, id, { lane: "Hire", category: "professional", role, format: "one_to_one", timeSensitive: false }) === null;

function hireMemberships(w: World, id: MemberId): Membership[] {
  const p = profileOf(w, id);
  if (!p || !known(p.seniority)) return [];
  if (p.kind === "job") {
    if (!workModeAllows(w, id, "jobsOffering")) return [];
    if (!p.family || !known(p.payMin) || !known(p.payMax) || !memberOk(w, id, "provider")) return [];
    const markets = careerMarkets(w, id);
    const rawCap = known(p.seatCap) ? p.seatCap : p.openings;
    const capacity = known(rawCap) ? Math.max(0, Math.floor(rawCap)) : 0;
    return markets.map(market => ({ id: jobEntityId(p, market, markets.length), lane: "Hire" as const, side: "Offering" as const, market, capacity }));
  }
  if (!workModeAllows(w, id, "jobsSeeking")) return [];
  if (!known(p.floor) || !memberOk(w, id, "seeker")) return [];
  const rawRecent = w.get(id)?.recentProactive;
  const recent = known(rawRecent) ? Math.max(0, rawRecent) : 0;
  const capacity = Math.max(0, laneLimits("Hire").weeklyCapacity - recent);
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
    const offers = j.family ? [family(j.family)] : [];
    return {
      offers,
      seeks: [...j.must.flatMap(m => levels(m.skill, m.min)), ...j.nice.flatMap(s => levels(s, NICE_LEVEL))],
      interests: offers,
    };
  }
  const c = candidateOf(w, e.memberId);
  if (!c) return { offers: [], seeks: [], interests: [] };
  const fam = familyOfEntity(c, e);
  const seeks = fam ? [family(fam)] : [];
  return { offers: heldSkills(c), seeks, interests: seeks };
}

const levelPoints = (level: number): number => {
  const safe = Number.isFinite(level) ? level : 1;
  return Math.floor((Math.min(TOP_LEVEL, Math.max(1, Math.round(safe))) - 1) * standingCeiling / (TOP_LEVEL - 1));
};

function standing(w: World, e: MatchEntity): EntityStanding {
  if (e.lane === "Cofounder") return networkVectors.standing(w, e);
  if (e.lane === "Gig") return gigStanding(w, e);
  const p = profileOf(w, e.memberId);
  if (!p) return { standing: 0, uncertainty: standingUncertaintyFor(0, false), evidenceIds: [] };
  const seniority = known(p.seniority) ? p.seniority : 1;
  const reviewed = p.kind === "job" ? new Set<string>() : new Set([
    p.seniorityReviewedIn,
    ...[...p.skills.values()].filter(s => Number.isFinite(s.level) && s.level >= seniority).map(s => s.reviewedIn),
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
      || (hasAnyReviewedSkill && seniority >= 4));
  const level = [{ points: levelPoints(seniority), reviewed: !explicitlyUnverified }];
  const evidenceIds = [...new Set([p.seniorityFacetId, ...reviewed])].filter(id => id !== undefined);
  return { standing: standingFromEvidence(level), uncertainty: standingUncertaintyFor(reviewed.size, p.kind === "job"), evidenceIds };
}

const clampValue = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(pairValueScale, Math.round(v))) : 0);
function payHeadroom(floor: number, payMax: number): number {
  if (!Number.isFinite(floor) || !Number.isFinite(payMax)) return 0;
  return clampValue(pairValueScale / 2 + Math.floor((payMax - floor) * pairValueScale * 5 / (2 * Math.max(20, floor))));
}
function payFit(payMin: number, payMax: number, floor: number): number {
  if (!Number.isFinite(payMin) || !Number.isFinite(payMax) || !Number.isFinite(floor)) return 0;
  if (floor <= payMin) return pairValueScale;
  if (payMax <= payMin) return pairValueScale / 2;
  return clampValue(pairValueScale - Math.floor((floor - payMin) * (pairValueScale / 2) / (payMax - payMin)));
}

function workStylePaceDelta(c: CandidateProfile, j: JobProfile): number {
  if (!careerCapitalAllowed("work_style")) return 0;
  let delta = 0;
  if (j.mode && c.modes.has(j.mode)) delta += 15;
  if (known(c.startWeeks) && known(j.urgency) && j.urgency > 1) {
    if (c.startWeeks <= 2) delta += j.urgency >= 3 ? 80 : 40;
    else if (c.startWeeks >= 8) delta -= j.urgency >= 3 ? 60 : 35;
  }
  return delta;
}

const EMPTY_HIRE_TAGS: readonly StructuredTagRecord[] = Object.freeze([]);

function hireStructuredTagsFor(w: World, id: MemberId): readonly StructuredTagRecord[] {
  const map = w.input.entityTags;
  if (!map || typeof map !== "object") return EMPTY_HIRE_TAGS;
  const cache = worldScratch(w, "hireStructuredTags", () => new Map<MemberId, readonly StructuredTagRecord[]>());
  const existing = cache.get(id);
  if (existing !== undefined) return existing;
  const raw = Object.hasOwn(map, id) ? map[id] : undefined;
  if (!Array.isArray(raw) || raw.length === 0) { cache.set(id, EMPTY_HIRE_TAGS); return EMPTY_HIRE_TAGS; }
  const member = w.get(id)?.m;
  const minor = !member || !canBeMatched(member.age);
  const projected = projectTagsForLane(raw, "Hire", minor, false);
  cache.set(id, projected);
  return projected;
}

function hireIdfOf(w: World): TagIdfTable | undefined {
  return worldScratch(w, "hireTagIdf", () => {
    const map = w.input.entityTags;
    if (!map || typeof map !== "object") return undefined;
    const lists = w.ids
      .map(id => (Object.hasOwn(map, id) ? map[id] : undefined))
      .filter((xs): xs is readonly StructuredTagRecord[] => Array.isArray(xs) && xs.length > 0);
    return lists.length ? buildTagIdfTable(lists, "Hire") : undefined;
  });
}

function employerResponsivenessDelta(w: World, jobId: MemberId): number {
  const cache = worldScratch(w, "employerResponsiveness", () => {
    const stats = new Map<MemberId, { sent: number; answered: number }>();
    for (const r of w.interactions) {
      if (!Number.isFinite(r.at) || r.at > w.now || w.now - r.at > 60 * DAY) continue;
      const seat = r.participants.find(id => jobOf(w, id) !== null);
      const cand = r.participants.find(id => candidateOf(w, id) !== null);
      if (!seat || !cand) continue;
      const seatCanon = w.canonical(seat);
      const candCanon = w.canonical(cand);
      const candAccepted = r.acceptedBy?.some(id => w.canonical(id) === candCanon) === true;
      // A completed interview or an accepted hire means the employer
      // answered, even when the feedback record carries no acceptedBy.
      // An expired probe the candidate never accepted is candidate
      // silence, not an employer non-answer.
      const empAnswered = r.acceptedBy?.some(id => w.canonical(id) === seatCanon) === true
        || r.declinedBy?.some(id => w.canonical(id) === seatCanon) === true
        || r.outcome === "completed" || r.hireAcceptedAt !== undefined;
      const countsAsSent = candAccepted || empAnswered;
      if (!countsAsSent) continue;
      let cur = stats.get(seatCanon);
      if (!cur) { cur = { sent: 0, answered: 0 }; stats.set(seatCanon, cur); }
      cur.sent++;
      if (empAnswered) cur.answered++;
    }
    return stats;
  });
  const st = cache.get(w.canonical(jobId));
  if (!st || st.sent < 2) return 0;
  const rate = st.answered / st.sent;
  if (rate >= 0.7) return 20;
  if (rate < 0.5) return -Math.round((60 * (0.5 - rate)) / 0.5);
  return 0;
}

function hireBasePackValue(w: World, a: MatchProfile, b: MatchProfile): number {
  if (w.canonical(a.memberId) === w.canonical(b.memberId)) return 0;
  const ja = jobOf(w, a.memberId), cb = candidateOf(w, b.memberId);
  if (ja && cb) {
    if (!known(ja.payMin) || !known(ja.payMax) || !known(cb.floor)) return 0;
    return clampValue(payFit(ja.payMin, ja.payMax, cb.floor) + workStylePaceDelta(cb, ja));
  }
  const ca = candidateOf(w, a.memberId), jb = jobOf(w, b.memberId);
  if (ca && jb) {
    if (!known(ca.floor) || !known(jb.payMax)) return 0;
    return clampValue(payHeadroom(ca.floor, jb.payMax) + workStylePaceDelta(ca, jb) + employerResponsivenessDelta(w, jb.id));
  }
  return 0;
}

function packValue(w: World, a: MatchProfile, b: MatchProfile): number {
  if (a.lane === "Cofounder" || b.lane === "Cofounder") return cofounderPackValue(w, a, b);
  if (a.lane === "Gig" || b.lane === "Gig") return gigPackValue(w, a, b);
  if (w.canonical(a.memberId) === w.canonical(b.memberId)) return 0;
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
  if (w.canonical(a.memberId) === w.canonical(b.memberId)) return 0;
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

const packClasses = Object.freeze({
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
});

export const careerVectors: PackVectors = Object.freeze({ memberships, tags, standing, packValue, packBound, packClasses });
