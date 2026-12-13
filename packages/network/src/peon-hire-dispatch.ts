import { createHash } from "node:crypto";
import { isBusinessDomain, type Facet, type Intent, type MemberId } from "@thenetwork/core";
import { hireEvidenceCurrent } from "../../core/src/generated/peonHireDispatch.ts";
import { standingIntentLive } from "../../core/src/standing-intent.ts";
import {
  hasBusinessTagPrefix, isBusinessGigDetails, isBusinessGigSearchDetails, isBusinessJobDetails, isBusinessSearchDetails, isBusinessTagExact, SAFETY, stripBusinessTag, T,
  type BusinessTagKey,
} from "../../engine/src/packs/peon/schema.ts";
import { isSeatId, postingIdOf } from "./jobs.ts";
import { gigPostingIdOf, isGigSeatId } from "../../engine/src/packs/business/seats.ts";

export interface HireSeat {
  id: MemberId;
  manager: MemberId;
  /** Legacy reviews without this exact source cannot authorize new contact. */
  evidence?: Pick<HireEvidence, "search" | "posting">;
}

interface HireEvidence {
  search?: string;
  posting?: string;
  verified: boolean;
  companyAllowed: boolean;
}

type Records = { intents: readonly Intent[]; facets: readonly Facet[] };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ordered = (items: readonly string[]) => [...new Set(items)].sort();
const current = (fact: Facet, now: number) => Number.isFinite(now)
  && (fact.validFrom === undefined || (Number.isFinite(fact.validFrom) && fact.validFrom <= now))
  && (fact.validTo === undefined || (Number.isFinite(fact.validTo) && now <= fact.validTo));
const matchable = (fact: Facet) => fact.scope === "matchable" || fact.scope === "shareable";
const readable = (fact: Facet) => matchable(fact) || fact.scope === "agent_private";
const candidateSafetyClear = (rows: readonly Facet[]) =>
  !rows.some(fact => readable(fact) && (fact.tags.includes(SAFETY.scam) || fact.tags.includes(SAFETY.fakeCandidate)));
const searchFieldKeys: readonly BusinessTagKey[] = ["entity", "family", "jobType", "timezone", "seniority", "skill", "demonstrated", "floor", "mode", "area", "auth", "needsSponsor", "cred", "start"];
const postingFieldKeys: readonly BusinessTagKey[] = ["family", "jobType", "timezone", "seniority", "pay", "mode", "market", "area", "must", "nice", "sponsors", "credRequired", "fillBy"];
const gigSearchFieldKeys: readonly BusinessTagKey[] = ["entity", "gigCategory", "skill", "gigFloor", "gigWindow", "gigTurnaround", "mode", "area", "cred", "gigCompleted", "gigOnTimePct"];
const gigPostingFieldKeys: readonly BusinessTagKey[] = ["gigCategory", "gigRate", "gigWindow", "gigTurnaround", "gigComplexity", "gigPrivateHome", "mode", "market", "area", "must", "nice", "skill", "credRequired"];
const canonicalBusinessTag = (tag: string, keys: readonly BusinessTagKey[]): string | undefined => {
  for (const key of keys) {
    if (!T[key].endsWith(":")) {
      if (isBusinessTagExact(tag, key)) return T[key];
      continue;
    }
    const val = stripBusinessTag(tag, key);
    if (val !== undefined && val.length > 0) return `${T[key]}${val}`;
  }
  return undefined;
};

function projectedOpenings(
  posting: Intent | undefined,
  ownerFacts: readonly Facet[],
  seatId: MemberId,
  postingId: string,
  projected: boolean,
): string[] {
  if (projected) {
    return ownerFacts.filter(fact => matchable(fact) && fact.id === `${seatId}:openings`)
      .flatMap(fact => fact.tags)
      .map(tag => stripBusinessTag(tag, "openings"))
      .filter((v): v is string => v !== undefined)
      .map(v => `${T.openings}${v}`);
  }
  if (!posting) return [];
  let posted: number | undefined;
  for (const fact of ownerFacts) {
    if (!matchable(fact) || !fact.tags.some(tag => stripBusinessTag(tag, "posting") === postingId)) continue;
    for (const tag of fact.tags) {
      const raw = stripBusinessTag(tag, "openings");
      if (raw === undefined) continue;
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0) posted = Math.max(posted ?? 0, n);
    }
  }
  return [`${T.openings}${posting.status === "active" ? (posted ?? 1) : 0}`];
}

function readGigEvidence(records: Records, seat: HireSeat, candidate: MemberId, now: number, projected: boolean): HireEvidence {
  const postingId = gigPostingIdOf(seat.id), postingOwner = projected ? seat.id : seat.manager;
  if (!postingId) return { verified: false, companyAllowed: false };
  const exactApp = (row: Intent | Facet) => row.app === undefined || isBusinessDomain(row.app);
  const posting = records.intents.find(intent => intent.id === postingId && intent.memberId === postingOwner && exactApp(intent)
    && intent.category === "professional" && isBusinessGigDetails(intent.details) && standingIntentLive(intent, now));
  const searches = records.intents.filter(intent => intent.memberId === candidate && exactApp(intent)
    && intent.category === "professional" && isBusinessGigSearchDetails(intent.details) && standingIntentLive(intent, now));
  const facts = records.facets.filter(fact => exactApp(fact) && current(fact, now));
  const candidateFacts = facts.filter(fact => fact.memberId === candidate);
  const candidateTags = candidateFacts.filter(matchable).flatMap(fact => fact.tags);
  const goal = searches.length === 1 && candidateTags.some(tag => stripBusinessTag(tag, "entity") === "gig_worker") ? searches[0] : undefined;
  const posterFacts = facts.filter(fact => fact.memberId === postingOwner);
  const hasPostingTag = (fact: Facet) => fact.tags.some(tag => stripBusinessTag(tag, "posting") === postingId);
  const approvedTerms = posterFacts.filter(fact => matchable(fact) && hasPostingTag(fact))
    .flatMap(fact => fact.tags)
    .map(tag => canonicalBusinessTag(tag, gigPostingFieldKeys))
    .filter((v): v is string => v !== undefined);
  const openings = projectedOpenings(posting, posterFacts, seat.id, postingId, projected);
  const canonicalCandidateTags = candidateTags
    .map(tag => canonicalBusinessTag(tag, gigSearchFieldKeys))
    .filter((v): v is string => v !== undefined);
  const phoneUnverified = (rows: readonly Facet[]) => rows.some(fact => readable(fact)
    && fact.tags.some(tag => tag === "peon:gig_phone_unverified" || tag === "business:gig_phone_unverified"));
  const scamFree = (rows: readonly Facet[]) => !rows.some(fact => readable(fact) && fact.tags.includes(SAFETY.scam));
  const privateHome = approvedTerms.includes(T.gigPrivateHome);
  const establishedTrust = posterFacts.some(fact => readable(fact) && fact.tags.some(tag => isBusinessTagExact(tag, "gigEstablishedTrust")));
  const workerClear = candidateSafetyClear(candidateFacts);
  return {
    ...(goal ? { search: digest([goal.id, goal.objective, goal.createdAt, ordered(canonicalCandidateTags)]) } : {}),
    ...(posting && approvedTerms.some(tag => hasBusinessTagPrefix(tag, "gigRate")) ? {
      posting: digest([posting.id, posting.objective, posting.createdAt, ordered(approvedTerms), ordered(openings)]),
    } : {}),
    verified: scamFree(posterFacts) && !phoneUnverified(posterFacts) && workerClear && !phoneUnverified(candidateFacts)
      && (!privateHome || establishedTrust),
    companyAllowed: true,
  };
}

/** Project review evidence from either the job seat snapshot or the manager's persisted rows. */
export function readHireEvidence(records: Records, seat: HireSeat, candidate: MemberId, now: number, projected: boolean): HireEvidence {
  const absent = { verified: false, companyAllowed: false };
  if (!Number.isFinite(now) || seat.manager === candidate || seat.id === candidate) return absent;
  if (isGigSeatId(seat.id)) return readGigEvidence(records, seat, candidate, now, projected);
  if (!isSeatId(seat.id)) return absent;
  const postingId = postingIdOf(seat.id), postingOwner = projected ? seat.id : seat.manager;
  if (!postingId) return absent;
  const exactApp = (row: Intent | Facet) => row.app === undefined || isBusinessDomain(row.app);
  const posting = records.intents.find(intent => intent.id === postingId && intent.memberId === postingOwner && exactApp(intent)
    && intent.category === "professional" && isBusinessJobDetails(intent.details) && standingIntentLive(intent, now));
  const searches = records.intents.filter(intent => intent.memberId === candidate && exactApp(intent)
    && intent.category === "professional" && isBusinessSearchDetails(intent.details) && standingIntentLive(intent, now));
  const facts = records.facets.filter(fact => exactApp(fact) && current(fact, now));
  const candidateFacts = facts.filter(fact => fact.memberId === candidate);
  const candidateTags = candidateFacts.filter(matchable).flatMap(fact => fact.tags);
  const goal = searches.length === 1 && candidateTags.some(tag => stripBusinessTag(tag, "entity") === "candidate") ? searches[0] : undefined;
  const employerFacts = facts.filter(fact => fact.memberId === postingOwner);
  const employerTags = employerFacts.filter(matchable).flatMap(fact => fact.tags);
  const companies = ordered(employerTags.map(tag => stripBusinessTag(tag, "company")).filter((v): v is string => v !== undefined));
  const company = companies.length === 1 ? companies[0] : undefined;
  const hasPostingTag = (fact: Facet) => fact.tags.some(tag => stripBusinessTag(tag, "posting") === postingId);
  const approvedTerms = employerFacts.filter(fact => matchable(fact) && hasPostingTag(fact))
    .flatMap(fact => fact.tags)
    .map(tag => canonicalBusinessTag(tag, postingFieldKeys))
    .filter((v): v is string => v !== undefined);
  const openings = projectedOpenings(posting, employerFacts, seat.id, postingId, projected);
  // A private boundary can block contact but is never itself part of the posting or reveal.
  const excluded = !!company && candidateFacts.some(fact => (matchable(fact) || (fact.kind === "boundary" && fact.scope === "agent_private"))
    && fact.tags.some(tag => stripBusinessTag(tag, "exclude") === company));
  const canonicalCandidateTags = candidateTags
    .map(tag => canonicalBusinessTag(tag, searchFieldKeys))
    .filter((v): v is string => v !== undefined);
  return {
    ...(goal ? { search: digest([goal.id, goal.objective, goal.createdAt, ordered(canonicalCandidateTags)]) } : {}),
    ...(posting && approvedTerms.some(tag => hasBusinessTagPrefix(tag, "pay")) ? {
      posting: digest([posting.id, posting.objective, posting.createdAt, company, ordered(approvedTerms), ordered(openings)]),
    } : {}),
    verified: !!company && employerTags.some(tag => isBusinessTagExact(tag, "verified"))
      && !employerFacts.some(fact => readable(fact) && fact.tags.includes(SAFETY.scam))
      && candidateSafetyClear(candidateFacts),
    companyAllowed: !excluded,
  };
}

export function hireSeatCurrent(seat: HireSeat, current: HireEvidence): boolean {
  return hireEvidenceCurrent(!!current.search, !!seat.evidence?.search && seat.evidence.search === current.search,
    !!seat.evidence?.posting && seat.evidence.posting === current.posting, current.verified, current.companyAllowed);
}
